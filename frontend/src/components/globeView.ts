import Globe from 'globe.gl';
import type { satelliteInformation, visualSnapshot } from '../dataPipeline/apiClient';

type GlobePoint = {
  id: string;
  lat: number;
  lng: number;
  kind: 'satellite' | 'debris';
  status?: satelliteInformation['status'];
};

const MAX_DEBRIS_POINTS = 2_000;
const statusColor: Record<satelliteInformation['status'], string> = {
  NOMINAL: '#22d3ee', WARNING: '#fbbf24', CRITICAL: '#f87171',
};

function buildOrbit(satellite: satelliteInformation): { name: string; coords: [number, number, number][] } {
  const inclination = Math.max(24, Math.min(82, Math.abs(satellite.lat) + 18)) * Math.PI / 180;
  const phaseOffset = satellite.lon * Math.PI / 180;
  const coords: [number, number, number][] = [];
  for (let step = 0; step <= 120; step++) {
    const phase = step / 120 * Math.PI * 2;
    const lat = Math.asin(Math.sin(inclination) * Math.sin(phase)) * 180 / Math.PI;
    const lng = ((Math.atan2(Math.cos(inclination) * Math.sin(phase), Math.cos(phase)) * 180 / Math.PI + phaseOffset + 540) % 360) - 180;
    coords.push([lat, lng, 0.035]);
  }
  return { name: `${satellite.id} orbital track`, coords };
}

export function initializeGlobeView(
  container: HTMLElement,
  localTextureUrl: string,
  onSelectSatellite: (id: string) => void,
) {
  const globe = new Globe(container, {
    animateIn: false,
    waitForGlobeReady: false,
    rendererConfig: { alpha: true, antialias: true, powerPreference: 'low-power' },
  });
  globe.pauseAnimation();
  const material = globe.globeMaterial() as {
    color: { set: (color: number) => void };
    emissive: { set: (color: number) => void };
    shininess: number;
  };
  material.color.set(0xb5c9d5);
  material.emissive.set(0x07111d);
  material.shininess = 3;

  globe
    .backgroundColor('rgba(4, 9, 18, 0)')
    .globeImageUrl(localTextureUrl)
    // The local processed map stays dark; the built-in Phong material shades the night hemisphere.
    .showGraticules(true)
    .showAtmosphere(true)
    .atmosphereColor('#1ba9c4')
    .atmosphereAltitude(0.13)
    .pointsMerge(false)
    .pointLat((point: object) => (point as GlobePoint).lat)
    .pointLng((point: object) => (point as GlobePoint).lng)
    .pointColor((point: object) => {
      const item = point as GlobePoint;
      return item.kind === 'satellite' ? statusColor[item.status ?? 'NOMINAL'] : 'rgba(165, 184, 202, 0.52)';
    })
    .pointRadius((point: object) => (point as GlobePoint).kind === 'satellite' ? 0.24 : 0.075)
    .pointAltitude((point: object) => (point as GlobePoint).kind === 'satellite' ? 0.035 : 0.012)
    .pointLabel((point: object) => {
      const item = point as GlobePoint;
      return item.kind === 'satellite' ? `${item.id} · ${item.status}` : `Debris · ${item.id}`;
    })
    .pointsTransitionDuration(0)
    .pathPoints('coords')
    .pathPointLat((point: object) => (point as [number, number, number])[0])
    .pathPointLng((point: object) => (point as [number, number, number])[1])
    .pathPointAlt((point: object) => (point as [number, number, number])[2])
    .pathColor(() => '#38d8e8')
    .pathStroke(0.16)
    .pathDashLength(0.07)
    .pathDashGap(0.025)
    .pathDashAnimateTime(0)
    .pathTransitionDuration(0)
    .onPointClick((point: object) => {
      const item = point as GlobePoint;
      if (item.kind === 'satellite') onSelectSatellite(item.id);
    });

  let latestSnapshot: visualSnapshot | null = null;
  let selectedId = '';

  const resize = () => {
    const rect = container.getBoundingClientRect();
    if (rect.width && rect.height) globe.width(rect.width).height(rect.height);
  };
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  resize();
  container.addEventListener('pointermove', (event) => {
    const rect = container.getBoundingClientRect();
    const coordinates = globe.toGlobeCoords(event.clientX - rect.left, event.clientY - rect.top);
    const readout = document.getElementById('map-coordinate');
    if (!readout) return;
    readout.textContent = coordinates
      ? `LAT ${coordinates.lat >= 0 ? '+' : ''}${coordinates.lat.toFixed(2)}° · LON ${coordinates.lng >= 0 ? '+' : ''}${coordinates.lng.toFixed(2)}°`
      : 'LAT — · LON —';
  });
  container.addEventListener('pointerleave', () => {
    const readout = document.getElementById('map-coordinate');
    if (readout) readout.textContent = 'LAT — · LON —';
  });

  function updateOrbit(focus = false): void {
    const selected = latestSnapshot?.satellites.find((satellite) => satellite.id === selectedId);
    globe.pathsData(selected ? [buildOrbit(selected)] : []);
    if (focus && selected) globe.pointOfView({ lat: selected.lat, lng: selected.lon, altitude: 2.25 }, 450);
  }

  function setSnapshot(snapshot: visualSnapshot): void {
    latestSnapshot = snapshot;
    const satellites: GlobePoint[] = snapshot.satellites
      .filter((satellite) => Number.isFinite(satellite.lat) && Number.isFinite(satellite.lon))
      .map((satellite) => ({ id: satellite.id, lat: satellite.lat, lng: satellite.lon, kind: 'satellite', status: satellite.status }));
    const debrisCount = snapshot.debris_cloud.length;
    const step = Math.max(1, Math.ceil(debrisCount / MAX_DEBRIS_POINTS));
    const debris: GlobePoint[] = [];
    for (let index = 0; index < debrisCount && debris.length < MAX_DEBRIS_POINTS; index += step) {
      const item = snapshot.debris_cloud[index];
      if (Number.isFinite(item[1]) && Number.isFinite(item[2])) {
        debris.push({ id: item[0], lat: item[1], lng: item[2], kind: 'debris' });
      }
    }
    globe.pointsData([...satellites, ...debris]);
    updateOrbit();
  }

  function setSelectedSatellite(id: string): void {
    selectedId = id;
    updateOrbit(true);
  }

  return {
    setSnapshot,
    setSelectedSatellite,
    setVisible(visible: boolean) {
      if (visible) globe.resumeAnimation();
      else globe.pauseAnimation();
      if (visible) resize();
    },
  };
}
