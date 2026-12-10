import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { animate } from 'motion';
import type { AnalyticsSnapshot, visualSnapshot } from '../dataPipeline/apiClient';

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
type SeriesKey = 'active' | 'debris' | 'risk' | 'avoided' | 'fuel' | 'burn';
type SparkSeries = { host: HTMLElement; plot: uPlot };
const sparkHosts: Record<SeriesKey, string> = {
  active: 'kpi-spark-active', debris: 'kpi-spark-debris', risk: 'kpi-spark-risk',
  avoided: 'kpi-spark-avoided', fuel: 'kpi-spark-fuel', burn: 'kpi-spark-burn',
};
const sparkColors: Record<SeriesKey, string> = {
  active: '#38bdf8', debris: '#94a3b8', risk: '#f87171',
  avoided: '#34d399', fuel: '#38bdf8', burn: '#fbbf24',
};
const history: Record<SeriesKey, number[]> = {
  active: [], debris: [], risk: [], avoided: [], fuel: [], burn: [],
};
const plots = new Map<SeriesKey, SparkSeries>();
const numberAnimations = new WeakMap<HTMLElement, { stop: () => void }>();

function formatNumber(value: number): string {
  return numberFormat.format(Math.round(value));
}

function animateNumber(elementId: string, target: number, format: (value: number) => string): void {
  const element = document.getElementById(elementId);
  if (!element || !Number.isFinite(target)) return;

  const previous = Number(element.dataset.value ?? 0);
  element.dataset.value = String(target);
  numberAnimations.get(element)?.stop();
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    element.textContent = format(target);
    return;
  }
  const playback = animate(previous, target, {
    duration: 0.36,
    ease: 'easeOut',
    onUpdate: (value) => { element.textContent = format(value); },
  });
  numberAnimations.set(element, playback);
}

export function initializeKpiSparklines(): void {
  (Object.keys(sparkHosts) as SeriesKey[]).forEach((key) => {
    const host = document.getElementById(sparkHosts[key]);
    if (!host || plots.has(key)) return;
    const rect = host.getBoundingClientRect();
    const plot = new uPlot({
      width: Math.max(36, Math.floor(rect.width)),
      height: Math.max(20, Math.floor(rect.height)),
      scales: { x: { time: false }, y: { auto: true } },
      axes: [],
      legend: { show: false },
      cursor: { show: false },
      series: [{}, { stroke: sparkColors[key], width: 1.5, fill: `${sparkColors[key]}16` }],
      padding: [2, 1, 2, 1],
    }, [[], []], host);
    plots.set(key, { host, plot });
  });

  const observer = new ResizeObserver((entries) => {
    entries.forEach(({ target, contentRect }) => {
      const entry = [...plots.values()].find(({ host }) => host === target);
      if (entry && contentRect.width > 0 && contentRect.height > 0) {
        entry.plot.setSize({ width: Math.floor(contentRect.width), height: Math.floor(contentRect.height) });
      }
    });
  });
  plots.forEach(({ host }) => observer.observe(host));
}

function addSample(key: SeriesKey, value: number): void {
  const points = history[key];
  points.push(Number.isFinite(value) ? value : 0);
  if (points.length > 60) points.shift();
  const plotEntry = plots.get(key);
  if (!plotEntry) return;
  const x = points.map((_, index) => index);
  plotEntry.plot.setData([x, points]);
}

function updateDetail(id: string, current: number, previous: number | undefined, label: string): void {
  const element = document.getElementById(id);
  if (!element) return;
  if (previous === undefined) element.textContent = label;
  else {
    const delta = current - previous;
    const sign = delta > 0 ? '+' : '';
    element.textContent = `${sign}${formatNumber(delta)} ${label}`;
  }
}

export function updateFleetKpis(snapshot: visualSnapshot): void {
  const satellites = snapshot.satellites ?? [];
  const critical = satellites.filter((satellite) => satellite.status === 'CRITICAL').length;
  const warning = satellites.filter((satellite) => satellite.status === 'WARNING').length;
  const fuel = satellites.reduce((total, satellite) => total + (satellite.fuel_kg || 0), 0);
  const debris = snapshot.debris_cloud?.length ?? 0;
  const previousActive = history.active.at(-1);
  const previousDebris = history.debris.at(-1);
  const previousRisk = history.risk.at(-1);
  const previousFuel = history.fuel.at(-1);

  animateNumber('kpi-active', satellites.length, formatNumber);
  animateNumber('kpi-debris', debris, formatNumber);
  animateNumber('kpi-fuel', fuel, (value) => value.toFixed(1));
  updateDetail('kpi-active-detail', satellites.length, previousActive, 'ACTIVE');
  updateDetail('kpi-debris-detail', debris, previousDebris, 'OBJECTS');
  updateDetail('kpi-risk-detail', critical + warning, previousRisk, 'ACTIVE ALERTS');
  updateDetail('kpi-fuel-detail', fuel, previousFuel, 'KG CHANGE');

  const riskValue = document.getElementById('kpi-risk');
  const riskCard = document.getElementById('kpi-risk-card');
  if (riskValue) riskValue.textContent = `${critical} / ${warning}`;
  riskCard?.classList.toggle('has-critical', critical > 0);
  riskCard?.classList.toggle('has-warning', critical === 0 && warning > 0);

  addSample('active', satellites.length);
  addSample('debris', debris);
  addSample('risk', critical + warning);
  addSample('fuel', fuel);
}

export function updateAnalyticsKpis(snapshot: AnalyticsSnapshot): void {
  const avoided = snapshot.debrisAvoided ?? 0;
  const previousAvoided = history.avoided.at(-1);
  animateNumber('kpi-avoided', avoided, formatNumber);
  updateDetail('kpi-avoided-detail', avoided, previousAvoided, 'AVOIDANCES');
  addSample('avoided', avoided);

  const now = Date.now();
  const burns = (snapshot.maneuvers ?? [])
    .filter((maneuver) => maneuver.type === 'BURN')
    .map((maneuver) => ({
      satelliteId: maneuver.satelliteId,
      start: new Date(maneuver.startTime).getTime(),
      end: new Date(maneuver.endTime).getTime(),
    }))
    .filter((maneuver) => Number.isFinite(maneuver.start) && Number.isFinite(maneuver.end) && maneuver.end > now)
    .sort((left, right) => left.start - right.start);

  const value = document.getElementById('kpi-next-burn');
  const detail = document.getElementById('kpi-burn-detail');
  if (!value || !detail) return;

  const nextBurn = burns[0];
  if (!nextBurn) {
    value.textContent = 'NONE';
    detail.textContent = 'NO BURNS SCHEDULED';
    addSample('burn', 0);
    return;
  }

  const seconds = nextBurn.start <= now ? 0 : Math.max(0, Math.ceil((nextBurn.start - now) / 1000));
  if (nextBurn.start <= now) {
    value.textContent = 'IN PROGRESS';
    detail.textContent = nextBurn.satelliteId;
  } else {
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    value.textContent = `T− ${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
    detail.textContent = nextBurn.satelliteId;
  }
  addSample('burn', seconds);
}
