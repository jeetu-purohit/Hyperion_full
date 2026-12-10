import Chart, { type ChartConfiguration, type Plugin } from 'chart.js/auto';
import type { visualSnapshot, satelliteInformation, AnalyticsSnapshot } from '../dataPipeline/apiClient';
import { cumulativeFuelConsumed } from '../dataPipeline/apiClient';
import type { stateManagement, AnalyticsStore } from '../dataPipeline/stateManagement';
import type { Point, ScriptableContext } from 'chart.js';

const cssToken = (name: string, fallback: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

const THEME = {
  bg: 'transparent',
  grid: 'rgba(148, 163, 184, 0.12)',
  text: cssToken('--text-dim', '#91a5b9'),
  foreground: cssToken('--text', '#e8f2fb'),
  accent: cssToken('--cyan', '#38bdf8'),
  accentSoft: 'rgba(56, 189, 248, 0.16)',
  safe: cssToken('--green', '#34d399'),
  warning: cssToken('--amber', '#fbbf24'),
  critical: cssToken('--red', '#f87171'),
  cooldown: 'rgba(100, 121, 145, 0.42)'
};

Chart.defaults.color = THEME.text;
Chart.defaults.font.family = "'JetBrains Mono', monospace";
Chart.defaults.font.size = 11;
Chart.defaults.elements.point.borderWidth = 0;
Chart.defaults.elements.bar.borderWidth = 0;
Chart.defaults.plugins.tooltip.backgroundColor = 'rgba(7, 14, 24, 0.94)';
Chart.defaults.plugins.tooltip.titleColor = THEME.foreground;
Chart.defaults.plugins.tooltip.bodyColor = THEME.text;
Chart.defaults.plugins.tooltip.padding = 10;
Chart.defaults.plugins.tooltip.cornerRadius = 8;
Chart.defaults.plugins.tooltip.displayColors = true;
Chart.defaults.plugins.tooltip.borderColor = 'rgba(145, 165, 185, 0.2)';
Chart.defaults.plugins.tooltip.borderWidth = 1;

let bullseyeChart: Chart;
let efficiencyChart: Chart;
let ganttChart: Chart;

let lastTimestamp: string | null = null;
let selectedSatelliteId: string | null = null;
 
// ─────────────────────────────────────────────────────────────────────────────
// BULLSEYE GEOMETRY HELPERS
// ─────────────────────────────────────────────────────────────────────────────

// Earth radius in km (WGS-84 mean)
const RE_KM = 6371.0;

// Maximum proximity radius shown on the bullseye (km). Debris beyond this is ignored.
const BULLSEYE_RANGE_KM = 10;

/**
 * Haversine great-circle distance between two geodetic points (surface-projected, km).
 * We use surface distance only — the snapshot lat/lon gives the sub-satellite point
 * and the chart is a 2-D proximity view, not a 3-D conjunction plot.
 */
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => d * (Math.PI / 180);
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return RE_KM * 2 * Math.asin(Math.sqrt(a));
}

/**
 * Initial bearing (°, 0 = North, clockwise) from point 1 → point 2.
 * Used to place debris at the correct angular position on the polar bullseye.
 */
function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => d * (Math.PI / 180);
  const dLon  = toRad(lon2 - lon1);
  const phi1  = toRad(lat1);
  const phi2  = toRad(lat2);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * (180 / Math.PI)) + 360) % 360;
}

/**
 * Convert polar (distKm, bearingDeg) → Cartesian (x, y) for the scatter chart.
 * Bearing 0° = North = up on chart (+Y), 90° = East = right (+X).
 *   x =  distKm * sin(bearing)
 *   y =  distKm * cos(bearing)
 */
function polarToCartesian(distKm: number, bearDeg: number): { x: number; y: number } {
  const rad = bearDeg * (Math.PI / 180);
  return { x: distKm * Math.sin(rad), y: distKm * Math.cos(rad) };
}

// ─────────────────────────────────────────────────────────────────────────────
// BULLSEYE POLAR PLUGIN
// Renders: 3 dashed rings (1 km / 5 km / 10 km), cardinal axes, 30° bearing ticks,
// ring distance labels, and the centre satellite marker.
// Coordinate space: x = East component (km), y = North component (km), origin = sat.
// ─────────────────────────────────────────────────────────────────────────────
const bullseyeRingsPlugin: Plugin = {
  id: 'bullseyeRings',
  afterDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    if (!chartArea) return;

    const xScale = scales['x'];
    const yScale = scales['y'];
    const originX = xScale.getPixelForValue(0);
    const originY = yScale.getPixelForValue(0);
    // px per 1 km — derived from the x-axis mapping
    const pxPerKm = Math.abs(xScale.getPixelForValue(1) - xScale.getPixelForValue(0));

    const rings = [
      { radiusKm: 1,  color: THEME.critical, label: '1 km'  },
      { radiusKm: 5,  color: THEME.warning,  label: '5 km'  },
      { radiusKm: 10, color: THEME.accent,   label: '10 km' },
    ];

    ctx.save();
    // Clip to chart area so nothing bleeds outside the panel
    ctx.beginPath();
    ctx.rect(chartArea.left, chartArea.top, chartArea.right - chartArea.left, chartArea.bottom - chartArea.top);
    ctx.clip();

    // ── Cardinal reference lines ────────────────────────────────────────────
    const outerRadiusPx = pxPerKm * BULLSEYE_RANGE_KM;
    ctx.save();
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(145, 165, 185, 0.16)';
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.8;
    for (let angleDeg = 0; angleDeg < 360; angleDeg += 90) {
      const rad = (angleDeg - 90) * (Math.PI / 180); // -90 so 0° = North = up
      ctx.beginPath();
      ctx.moveTo(originX, originY);
      ctx.lineTo(originX + outerRadiusPx * Math.cos(rad), originY + outerRadiusPx * Math.sin(rad));
      ctx.stroke();
    }
    ctx.restore();

    // ── Bearing ticks and labels every 30° ───────────────────────────────────
    ctx.save();
    ctx.font = "11px 'JetBrains Mono', monospace";
    ctx.fillStyle = THEME.text;
    for (let angleDeg = 0; angleDeg < 360; angleDeg += 30) {
      const rad = (angleDeg - 90) * (Math.PI / 180);
      const tickInner = outerRadiusPx * 0.94;
      const tickOuter = outerRadiusPx * 0.99;
      ctx.beginPath();
      ctx.moveTo(originX + tickInner * Math.cos(rad), originY + tickInner * Math.sin(rad));
      ctx.lineTo(originX + tickOuter * Math.cos(rad), originY + tickOuter * Math.sin(rad));
      ctx.strokeStyle = 'rgba(203, 213, 225, 0.54)';
      ctx.lineWidth = 1;
      ctx.stroke();
      const labelRadiusPx = outerRadiusPx * 0.82;
      const lx = originX + labelRadiusPx * Math.cos(rad);
      const ly = originY + labelRadiusPx * Math.sin(rad);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.globalAlpha = 0.72;
      ctx.fillText(`${angleDeg}°`, lx, ly);
    }
    ctx.restore();

    // ── Dashed range rings ───────────────────────────────────────────────────
    rings.forEach(({ radiusKm, color, label }) => {
      const canvasRadius = pxPerKm * radiusKm;
      if (canvasRadius < 2) return;

      ctx.beginPath();
      ctx.setLineDash([4, 6]);
      ctx.arc(originX, originY, canvasRadius, 0, Math.PI * 2);
      const ringGradient = ctx.createLinearGradient(originX - canvasRadius, originY, originX + canvasRadius, originY);
      ringGradient.addColorStop(0, `${color}55`);
      ringGradient.addColorStop(0.5, color);
      ringGradient.addColorStop(1, `${color}55`);
      ctx.strokeStyle = ringGradient;
      ctx.lineWidth = radiusKm === 10 ? 1.1 : 1.2;
      ctx.globalAlpha = 0.7;
      ctx.shadowColor = color;
      ctx.shadowBlur = 2;
      ctx.stroke();
      ctx.shadowBlur = 0;

      // Ring distance label — placed at the 0° (East / right) intercept
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.font = "11px 'JetBrains Mono', monospace";
      ctx.fillStyle = color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, originX + canvasRadius + 3, originY);
    });

    // ── Cardinal direction labels ─────────────────────────────────────────────
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.35;
    ctx.font = "11px 'JetBrains Mono', monospace";
    ctx.fillStyle = THEME.text;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const cardinalR = pxPerKm * BULLSEYE_RANGE_KM * 0.9;
    ctx.fillText('N', originX, originY - cardinalR);
    ctx.fillText('S', originX, originY + cardinalR);
    ctx.textAlign = 'left';
    ctx.fillText('E', originX + cardinalR, originY);
    ctx.textAlign = 'right';
    ctx.fillText('W', originX - cardinalR, originY);

    // ── Centre satellite dot ─────────────────────────────────────────────────
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(originX, originY, 8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
    ctx.shadowColor = THEME.accent;
    ctx.shadowBlur = 16;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(originX, originY, 4, 0, Math.PI * 2);
    ctx.fillStyle = THEME.accent;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(originX, originY, 4, 0, Math.PI * 2);
    ctx.strokeStyle = '#d9fcff';
    ctx.lineWidth = 1.3;
    ctx.stroke();

    ctx.restore();
  }
};

const criticalHaloPlugin: Plugin = {
  id: 'criticalPointHalos',
  afterDraw(chart) {
    const dataset = chart.data.datasets[2];
    const points = dataset?.data as Point[] | undefined;
    if (!points?.length) return;
    const xScale = chart.scales.x;
    const yScale = chart.scales.y;
    if (!xScale || !yScale) return;

    const pulse = (Math.sin(performance.now() / 420) + 1) / 2;
    const { ctx } = chart;
    ctx.save();
    points.forEach(({ x, y }) => {
      if (x == null || y == null) return;
      const px = xScale.getPixelForValue(x);
      const py = yScale.getPixelForValue(y);
      ctx.beginPath();
      ctx.arc(px, py, 8 + pulse * 5, 0, Math.PI * 2);
      ctx.strokeStyle = THEME.critical;
      ctx.globalAlpha = 0.18 + pulse * 0.3;
      ctx.lineWidth = 1.5;
      ctx.shadowColor = THEME.critical;
      ctx.shadowBlur = 8 + pulse * 7;
      ctx.stroke();
    });
    ctx.restore();
  }
};
const nowLinePlugin: Plugin = {
  id: 'maneuverNowLine',
  afterDraw(chart) {
    if (chart.canvas.id !== 'timeline-canvas' || !chart.chartArea || !chart.scales.x) return;
    const x = chart.scales.x.getPixelForValue(0);
    const { top, bottom, right } = chart.chartArea;
    const { ctx } = chart;
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.strokeStyle = THEME.accent;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = 1.2;
    ctx.shadowColor = THEME.accent;
    ctx.shadowBlur = 6;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = "11px 'JetBrains Mono', monospace";
    ctx.fillStyle = THEME.accent;
    ctx.textAlign = x > right - 40 ? 'right' : 'left';
    ctx.fillText('NOW', x > right - 40 ? x - 4 : x + 4, top + 12);
    ctx.restore();
  }
};
 
// ─────────────────────────────────────────────────────────────────────────────
// 1. Bullseye Chart
// ────────────────────────────────────────────────────────── ───────────────────
export function initBullseyeChart(canvasId: string) {
  const ctx = document.getElementById(canvasId) as HTMLCanvasElement;
  if (!ctx) return;
 
  const config: ChartConfiguration = {
    type: 'scatter',
    plugins: [bullseyeRingsPlugin, criticalHaloPlugin],
    data: {
      datasets: [
        { label: 'Safe',     data: [], backgroundColor: THEME.safe,     pointRadius: 4 },
        { label: 'Warning',  data: [], backgroundColor: THEME.warning,  pointRadius: 5 },
        { label: 'Critical', data: [], backgroundColor: THEME.critical, pointRadius: 7,
          borderColor: 'rgba(239,68,68,0.5)', borderWidth: 3 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (item) => {
              const x = item.parsed.x ?? 0; // East component (km)
              const y = item.parsed.y ?? 0; // North component (km)
              const dist = Math.sqrt(x * x + y * y).toFixed(2);
              const bear = ((Math.atan2(x, y) * (180 / Math.PI)) + 360) % 360;
              return [
                `Distance: ${dist} km`,
                `Bearing: ${bear.toFixed(0)}°`,
                `E: ${x.toFixed(2)} km  N: ${y.toFixed(2)} km`,
              ];
            }
          }
        }
      },
      scales: {
        x: { min: -BULLSEYE_RANGE_KM, max: BULLSEYE_RANGE_KM, grid: { display: false }, border: { display: false }, ticks: { display: false } },
        y: { min: -BULLSEYE_RANGE_KM, max: BULLSEYE_RANGE_KM, grid: { display: false }, border: { display: false }, ticks: { display: false } },
      }
    }
  };
 
  bullseyeChart = new Chart(ctx, config);
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    window.setInterval(() => {
      if (bullseyeChart && document.visibilityState === 'visible') bullseyeChart.draw();
    }, 180);
  }
 
  const select = document.getElementById('satellite-select') as HTMLSelectElement;
  if (select) {
    select.addEventListener('change', () => {
      selectedSatelliteId = select.value || null;
      setSelectedFuelRow(selectedSatelliteId);
    });
  }
}
 
// ─────────────────────────────────────────────────────────────────────────────
// 2. Per-Satellite Fuel List (DOM-rendered)
// ─────────────────────────────────────────────────────────────────────────────
function updateFuelList(satellites: satelliteInformation[]) {
  const list = document.getElementById('fuel-list');
  if (!list) return;
 
  list.innerHTML = '';
  const sorted = [...satellites].sort((a, b) => a.fuel_kg - b.fuel_kg);
 
  sorted.forEach((sat) => {
    const pct = Math.min(100, (sat.fuel_kg / 50) * 100);
    const levelClass = sat.fuel_kg < 10 ? 'fuel-item--critical' : sat.fuel_kg < 25 ? 'fuel-item--warning' : 'fuel-item--nominal';
 
    const item = document.createElement('div');
    item.className = `fuel-item ${levelClass}`;
    item.dataset.satelliteId = sat.id;
    item.setAttribute('role', 'button');
    item.tabIndex = 0;
    item.setAttribute('aria-pressed', 'false');
    item.setAttribute('aria-label', `Select ${sat.id}, ${sat.status.toLowerCase()}, ${sat.fuel_kg.toFixed(1)} kilograms fuel`);
    const selectSatellite = () => {
      const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
      if (!select) return;
      select.value = sat.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    item.addEventListener('click', selectSatellite);
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectSatellite();
      }
    });
    item.innerHTML = `
      <span class="fuel-item-status" aria-label="${sat.status.toLowerCase()}"></span>
      <span class="fuel-item-id" title="${sat.id}">${sat.id.replace(/^SAT-/, '')}</span>
      <div class="fuel-item-bar-bg"><div class="fuel-item-bar"></div></div>
      <span class="fuel-item-value">${sat.fuel_kg.toFixed(1)}kg</span>
    `;
    const bar = item.querySelector('.fuel-item-bar') as HTMLElement;
    bar.style.width = `${pct}%`;
    item.title = sat.id;
    list.appendChild(item);
  });

  const selectedId = (document.getElementById('satellite-select') as HTMLSelectElement | null)?.value;
  setSelectedFuelRow(selectedId || null);

  updateFuelSummary(satellites);
}

function setSelectedFuelRow(id: string | null): void {
  document.querySelectorAll<HTMLElement>('#fuel-list .fuel-item').forEach((item) => {
    const selected = Boolean(id && item.dataset.satelliteId === id);
    item.classList.toggle('is-selected', selected);
    item.setAttribute('aria-pressed', String(selected));
  });
}

function updateFuelSummary(satellites: satelliteInformation[]): void {
  const average = satellites.length
    ? satellites.reduce((total, satellite) => total + satellite.fuel_kg, 0) / satellites.length
    : 0;
  const avgNode = document.getElementById('fuel-average');
  const below25Node = document.getElementById('fuel-below-25');
  const below10Node = document.getElementById('fuel-below-10');
  if (avgNode) avgNode.textContent = satellites.length ? `${average.toFixed(1)} kg` : '—';
  if (below25Node) below25Node.textContent = String(satellites.filter((satellite) => satellite.fuel_kg < 25).length);
  if (below10Node) below10Node.textContent = String(satellites.filter((satellite) => satellite.fuel_kg < 10).length);

  const host = document.getElementById('fuel-histogram');
  if (!host) return;
  const binSize = 6.25;
  const bins = Array.from({ length: 8 }, () => 0);
  satellites.forEach(({ fuel_kg }) => {
    const index = Math.max(0, Math.min(7, Math.floor(Math.max(0, fuel_kg) / binSize)));
    bins[index]++;
  });
  const peak = Math.max(1, ...bins);
  host.setAttribute('aria-label', `Fuel distribution, ${satellites.length} satellites across 8 bins from 0 to 50 kilograms`);
  host.replaceChildren(...bins.map((count, index) => {
    const column = document.createElement('span');
    column.className = 'fuel-histogram-bin';
    column.title = `${(index * binSize).toFixed(1)}–${((index + 1) * binSize).toFixed(1)} kg: ${count} satellites`;
    column.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('i');
    bar.style.height = `${Math.max(3, count / peak * 100)}%`;
    bar.style.opacity = count ? '1' : '.35';
    column.append(bar);
    return column;
  }));
}
 
// ─────────────────────────────────────────────────────────────────────────────
// 3. Efficiency Chart
// ─────────────────────────────────────────────────────────────────────────────
export function initEfficiencyChart(canvasId: string) {
  const ctx = document.getElementById(canvasId) as HTMLCanvasElement;
  if (!ctx) return;
 
  // X = cumulative fuel consumed (kg), Y = cumulative collisions avoided.
  // Scatter rendered as a line — each new point appended as burns/avoidances happen.
  const config: ChartConfiguration<'scatter'> = {
    type: 'scatter',
    data: {
      datasets: [{
        label: 'Fleet Efficiency',
        data: [],
        borderColor: THEME.accent,
        backgroundColor: THEME.accentSoft,
        showLine: true,
        borderWidth: 2,
        tension: 0.25,
        pointRadius: 3,
        pointHoverRadius: 5,
        fill: true,
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (item) =>
              `Fuel: ${(item.parsed.x as number).toFixed(2)} kg  |  Avoided: ${item.parsed.y}`
          }
        }
      },
      scales: {
        x: {
          type: 'linear',
          grid: { color: THEME.grid },
          border: { display: false },
          ticks: { color: THEME.text, font: { size: 11 }, callback: (v) => `${v}kg` },
          title: { display: true, text: 'FUEL CONSUMED (KG)', font: { size: 11, family: "'Inter', sans-serif", weight: 600 }, color: THEME.text }
        },
        y: {
          type: 'linear',
          grid: { color: THEME.grid },
          border: { display: false },
          ticks: { color: THEME.text, font: { size: 11 }, stepSize: 1, precision: 0 },
          title: { display: true, text: 'COLLISIONS AVOIDED', font: { size: 11, family: "'Inter', sans-serif", weight: 600 }, color: THEME.text },
          min: 0,
        }
      }
    }
  };
 
  efficiencyChart = new Chart(ctx, config);
}
 
// ─────────────────────────────────────────────────────────────────────────────
// 4. Gantt Chart (clean — 2 datasets only)
// ─────────────────────────────────────────────────────────────────────────────
export function initGanttChart(canvasId: string) {
  const ctx = document.getElementById(canvasId) as HTMLCanvasElement;
  if (!ctx) return;
 
  // Start with EMPTY data — the analytics subscription will populate it within 3s.
  // This prevents the hardcoded placeholder flash and avoids row-count mismatches
  // when Chart.js tries to reconcile labels vs dataset lengths on the first update.
  const patternCanvas = document.createElement('canvas');
  patternCanvas.width = 8;
  patternCanvas.height = 8;
  const patternContext = patternCanvas.getContext('2d');
  let cooldownPattern: string | CanvasPattern = THEME.cooldown;
  if (patternContext) {
    patternContext.fillStyle = '#1c2939';
    patternContext.fillRect(0, 0, 8, 8);
    patternContext.strokeStyle = 'rgba(148, 163, 184, 0.34)';
    patternContext.lineWidth = 1;
    patternContext.beginPath();
    patternContext.moveTo(-2, 8);
    patternContext.lineTo(8, -2);
    patternContext.stroke();
    cooldownPattern = patternContext.createPattern(patternCanvas, 'repeat') ?? THEME.cooldown;
  }

  const config: ChartConfiguration = {
    type: 'bar',
    plugins: [nowLinePlugin],
    data: {
      labels: [],
      datasets: [
        {
          label: 'Burn Window',
          data: [],
          backgroundColor: (context: ScriptableContext<'bar'>) => {
            const area = context.chart.chartArea;
            if (!area) return THEME.accent;
            const gradient = context.chart.ctx.createLinearGradient(area.left, area.bottom, area.right, area.top);
            gradient.addColorStop(0, THEME.accent);
            gradient.addColorStop(1, THEME.safe);
            return gradient;
          },
          grouped: false,
          barThickness: 14,
          borderRadius: 7,
          borderSkipped: false,
        },
        {
          label: 'Thruster Cooldown (600s)',
          data: [],
          backgroundColor: cooldownPattern,
          grouped: false,
          barThickness: 14,
          borderRadius: 7,
          borderSkipped: false,
        }
      ]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => items.length ? String(items[0].chart.data.labels?.[items[0].dataIndex] ?? '') : '',
            label: (item) => {
              const raw = item.raw as [number, number];
              const start = raw[0];
              const end = raw[1];
              const stamp = (value: number) => value === 0 ? 'NOW' : value > 0 ? `T+${Math.round(value)}s` : `T${Math.round(value)}s`;
              const duration = Math.max(0, end - start);
              return [
                `${item.dataset.label}: ${stamp(start)} → ${stamp(end)}`,
                `Duration: ${Math.round(duration)}s`,
              ];
            },
          },
        }
      },
      scales: {
        x: {
          // Let Chart.js auto-scale to the actual data range so no maneuvers get clipped.
          // We only set a reasonable min so past burns (negative relative time) still show.
          grid: { color: THEME.grid },
          border: { display: false },
          ticks: {
            color: THEME.text,
            font: { size: 11 },
            maxTicksLimit: 8,
            stepSize: 500,
            callback: (val) => {
              const v = val as number;
              if (v === 0) return 'NOW';
              return v >= 0 ? `T+${v}s` : `T${v}s`;
            }
          }
        },
        y: {
          // stacked: true is required for the Gantt pattern: both burn and cooldown bars
          // share the same Y row per satellite. Without this they render as grouped bars
          // on separate rows, breaking the visual.
          stacked: false,
          grid: { display: false },
          border: { display: false },
          ticks: { color: THEME.text, font: { size: 11 } }
        }
      }
    }
  };
 
  ganttChart = new Chart(ctx, config);
}
 
// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTIONS
// ─────────────────────────────────────────────────────────────────────────────
export function setupChartSubscriptions(store: stateManagement) {
  store.subscribe((snapshot: visualSnapshot) => {
    if (!snapshot || snapshot.timestamp === lastTimestamp) return;
    lastTimestamp = snapshot.timestamp;
    updateDashboardCharts(snapshot);
  });
}
 
function updateSatelliteDropdown(satellites: satelliteInformation[]) {
  const select = document.getElementById('satellite-select') as HTMLSelectElement;
  if (!select) return;
 
  const currentValue = select.value;
  select.innerHTML = '<option value="">— SELECT SAT —</option>';
  satellites.forEach(sat => {
    const opt = document.createElement('option');
    opt.value = sat.id;
    opt.textContent = sat.id;
    select.appendChild(opt);
  });
 
  if (currentValue && satellites.find(s => s.id === currentValue)) {
    select.value = currentValue;
    selectedSatelliteId = currentValue;
  } else if (!selectedSatelliteId && satellites.length > 0) {
    select.value = satellites[0].id;
    selectedSatelliteId = satellites[0].id;
  }
}
 
function updateDashboardCharts(snapshot: visualSnapshot) {
  document.getElementById('bullseye-empty')?.classList.add('is-hidden');
  if (snapshot.satellites && snapshot.satellites.length > 0) {
    updateSatelliteDropdown(snapshot.satellites);
    updateFuelList(snapshot.satellites);
  }

  if (snapshot.debris_cloud && snapshot.debris_cloud.length > 0) {
    const selectedSat = selectedSatelliteId
      ? snapshot.satellites?.find(s => s.id === selectedSatelliteId)
      : snapshot.satellites?.[0];

    const safeData: Point[] = [];
    const warningData: Point[] = [];
    const criticalData: Point[] = [];

    if (selectedSat) {
      snapshot.debris_cloud.forEach((debris) => {
        // debris = [id, lat, lon, alt_km]
        const distKm = haversineKm(selectedSat.lat, selectedSat.lon, debris[1], debris[2]);

        // Only plot debris within the 10 km proximity zone
        if (distKm > BULLSEYE_RANGE_KM) return;

        // Convert to polar → cartesian for scatter chart
        // x = East component, y = North component (North = up on chart)
        const bear = bearingDeg(selectedSat.lat, selectedSat.lon, debris[1], debris[2]);
        const { x, y } = polarToCartesian(distKm, bear);

        if (distKm < 1.0)       criticalData.push({ x, y });
        else if (distKm < 5.0)  warningData.push({ x, y });
        else                    safeData.push({ x, y });
      });
    }

    bullseyeChart.data.datasets[0].data = safeData;
    bullseyeChart.data.datasets[1].data = warningData;
    bullseyeChart.data.datasets[2].data = criticalData;
    bullseyeChart.update('none');
  }
}
 
let lastAnalyticsTimestamp: string | null = null;
 
// ─── EFFICIENCY CURVE STATE ───────────────────────────────────────────────────
// Tracks the last debrisAvoided value we received so we only push a new point
// when either fuel has been burned OR a new avoidance event was registered.
// We read cumulativeFuelConsumed directly from apiClient (updated by accountFuelDelta).
let lastEfficiencyFuel = 0;
let lastDebrisAvoided  = 0;
 
export function setupAnalyticsSubscriptions(analyticsStore: AnalyticsStore) {
  analyticsStore.subscribe((snapshot: AnalyticsSnapshot) => {
    if (!snapshot || snapshot.timestamp === lastAnalyticsTimestamp) return;
    lastAnalyticsTimestamp = snapshot.timestamp;
    const now = Date.now();
 
    // ── 1. EFFICIENCY CURVE UPDATE ────────────────────────────────────────────
    // cumulativeFuelConsumed is a live module-level variable in apiClient.ts,
    // updated every time fetchSnapshot() runs accountFuelDelta().
    // snapshot.debrisAvoided is the cumulative count from the backend (or fallback).
    //
    // We push a new point ONLY when something actually changed — either more fuel
    // was burned since the last analytics tick, or more debris were avoided.
    // This makes the chart grow only when real events happen, matching Image 2.
    const fuelNow      = cumulativeFuelConsumed;
    const avoidsNow    = snapshot.debrisAvoided ?? 0;
    const fuelChanged  = fuelNow > lastEfficiencyFuel + 0.001; // >1g tolerance
    const avoidsChanged = avoidsNow > lastDebrisAvoided;
 
    if ((fuelChanged || avoidsChanged) && efficiencyChart?.data.datasets?.[0]) {
      const pts = efficiencyChart.data.datasets[0].data as { x: number; y: number }[];
 
      // Append the new (cumulative fuel, cumulative collisions) coordinate
      pts.push({ x: parseFloat(fuelNow.toFixed(3)), y: avoidsNow });
 
      // Cap to last 200 points so the chart never gets sluggish over a long session
      if (pts.length > 200) pts.splice(0, pts.length - 200);
 
      lastEfficiencyFuel  = fuelNow;
      lastDebrisAvoided   = avoidsNow;
 
      efficiencyChart.update('none'); // skip animation for real-time feel
    }
    const efficiencyPoints = efficiencyChart?.data.datasets?.[0]?.data as { x: number; y: number }[] | undefined;
    document.getElementById('efficiency-empty')?.classList.toggle('is-hidden', (efficiencyPoints?.length ?? 0) > 1);
 
    // ── 2. GANTT UPDATE ───────────────────────────────────────────────────────
    if (snapshot.maneuvers && ganttChart?.data.datasets) {
      // One row per UNIQUE satellite. A satellite may have multiple maneuvers
      // (e.g. evasion burn + recovery burn). We merge them into one row by
      // taking the first burn window and attaching a single cooldown after the
      // LAST burn end time, which is the correct physical interpretation.
      const satMap = new Map<string, { burns: [number,number][], lastEnd: number }>();
 
      snapshot.maneuvers
        .filter(m => m.type === 'BURN')   // only render BURN events; COAST has no block
        .forEach((maneuver) => {
          const startMs       = new Date(maneuver.startTime).getTime();
          const endMs         = new Date(maneuver.endTime).getTime();
          const relativeStart = (startMs - now) / 1000;
          const relativeEnd   = (endMs   - now) / 1000;
 
          if (!satMap.has(maneuver.satelliteId)) {
            satMap.set(maneuver.satelliteId, { burns: [], lastEnd: relativeEnd });
          }
          const entry = satMap.get(maneuver.satelliteId)!;
          entry.burns.push([relativeStart, relativeEnd]);
          entry.lastEnd = Math.max(entry.lastEnd, relativeEnd);
        });
 
      // Sort rows: soonest burn first so the schedule reads top-to-bottom chronologically
      const sorted = [...satMap.entries()].sort(
        ([, a], [, b]) => a.burns[0][0] - b.burns[0][0]
      );
 
      const labels:      string[]               = [];
      const burnData:    ([number,number] | null)[] = [];
      const cooldownData:([number,number] | null)[] = [];
 
      sorted.forEach(([satId, { burns, lastEnd }]) => {
        // Use first burn window as the displayed bar (widest span if multiple)
        const earliest = Math.min(...burns.map(b => b[0]));
        const latest   = Math.max(...burns.map(b => b[1]));
 
        labels.push(satId);
        burnData.push([earliest, latest]);
        // 600s mandatory cooldown starts at the end of the last burn
        cooldownData.push([lastEnd, lastEnd + 600]);
      });
 
      ganttChart.data.labels           = labels;
      ganttChart.data.datasets[0].data = burnData;
      ganttChart.data.datasets[1].data = cooldownData;
      const timelineScroll = document.querySelector('.timeline-scroll') as HTMLElement | null;
      const timelineContent = document.getElementById('timeline-chart-content');
      if (timelineScroll && timelineContent) {
        const minimumContentHeight = 56 + labels.length * 36;
        timelineContent.style.height = `${Math.max(timelineScroll.clientHeight, minimumContentHeight, 220)}px`;
      }
      ganttChart.resize();
      ganttChart.update('none');
      document.getElementById('timeline-empty')?.classList.toggle('is-hidden', labels.length > 0);
    }
  });
}
