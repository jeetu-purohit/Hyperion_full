import { Activity, AlertTriangle, createElement } from 'lucide';
import { animate } from 'motion';
import type { AnalyticsSnapshot, ManeuverEvent, satelliteInformation, visualSnapshot } from '../dataPipeline/apiClient';

type EventSeverity = 'critical' | 'warning' | 'info' | 'healthy';
type MissionEvent = { severity: EventSeverity; message: string; satelliteId?: string; timestamp: number };

const statusHistory = new Map<string, satelliteInformation['status']>();
const seenManeuvers = new Set<string>();
let previousDebrisAvoided: number | null = null;
let analyticsSeeded = false;
let currentSnapshot: visualSnapshot | null = null;
let currentAnalytics: AnalyticsSnapshot | null = null;
let selectionBound = false;

function eventIcon(severity: EventSeverity): SVGElement {
  const Icon = severity === 'critical' || severity === 'warning' ? AlertTriangle : Activity;
  return createElement(Icon, { 'aria-hidden': 'true' }) as SVGElement;
}

function formatUtc(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('en-GB', {
    timeZone: 'UTC', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function updateAlertSummary(satellites: satelliteInformation[]): void {
  const activeCount = satellites.filter((satellite) => satellite.status === 'CRITICAL' || satellite.status === 'WARNING').length;
  const badge = document.getElementById('global-alert-count');
  const button = document.getElementById('global-alerts-button');
  if (badge) badge.textContent = String(activeCount);
  button?.classList.toggle('has-alerts', activeCount > 0);
  button?.setAttribute('aria-label', `${activeCount} active fleet alerts; jump to alerts`);
}

function addMissionEvent(event: MissionEvent): void {
  const list = document.getElementById('alerts-list');
  if (!list) return;
  list.querySelector('.alerts-empty')?.remove();

  const entry = document.createElement('button');
  entry.type = 'button';
  entry.className = `alert-entry is-${event.severity}`;
  entry.title = event.satelliteId ? `Select ${event.satelliteId}` : event.message;
  entry.append(eventIcon(event.severity));

  const message = document.createElement('span');
  message.className = 'alert-message';
  message.textContent = event.message;
  const time = document.createElement('time');
  time.className = 'alert-time';
  time.dateTime = new Date(event.timestamp).toISOString();
  time.textContent = formatUtc(event.timestamp);
  entry.append(message, time);

  if (event.satelliteId) {
    entry.addEventListener('click', () => selectSatellite(event.satelliteId!));
  }
  list.prepend(entry);
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    animate(entry, { opacity: [0, 1], y: [-4, 0] }, { duration: 0.18, ease: 'easeOut' });
  }
  while (list.querySelectorAll('.alert-entry').length > 50) list.lastElementChild?.remove();
  const count = list.querySelectorAll('.alert-entry').length;
  const countEl = document.getElementById('event-feed-count');
  if (countEl) countEl.textContent = `${count} EVENT${count === 1 ? '' : 'S'}`;
}

function selectSatellite(id: string): void {
  const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
  if (!select || ![...select.options].some((option) => option.value === id)) return;
  select.value = id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  renderSelectedObject();
}

function renderSelectedObject(): void {
  if (!currentSnapshot) return;
  const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
  const selected = currentSnapshot.satellites.find((satellite) => satellite.id === select?.value)
    ?? currentSnapshot.satellites[0];
  if (!selected) return;
  if (select && select.value !== selected.id) {
    select.value = selected.id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const id = document.getElementById('selected-object-id');
  const status = document.getElementById('selected-object-status');
  const source = document.getElementById('selected-object-source');
  if (id) id.textContent = selected.id;
  if (source) source.textContent = 'TRACKED';
  if (status) {
    status.textContent = selected.status;
    status.className = `object-status is-${selected.status.toLowerCase()}`;
  }
  const lat = document.getElementById('selected-object-lat');
  const lon = document.getElementById('selected-object-lon');
  const fuel = document.getElementById('selected-object-fuel');
  if (lat) lat.textContent = `${selected.lat >= 0 ? '+' : ''}${selected.lat.toFixed(3)}°`;
  if (lon) lon.textContent = `${selected.lon >= 0 ? '+' : ''}${selected.lon.toFixed(3)}°`;
  if (fuel) fuel.textContent = `${selected.fuel_kg.toFixed(1)} kg`;
  const fuelBar = document.getElementById('selected-object-fuel-bar');
  if (fuelBar) {
    fuelBar.style.width = `${Math.max(0, Math.min(100, selected.fuel_kg / 50 * 100))}%`;
    fuelBar.className = selected.fuel_kg < 10 ? 'is-critical' : selected.fuel_kg < 25 ? 'is-warning' : '';
  }

  const maneuverLabel = document.getElementById('selected-object-maneuver');
  const latestManeuver = currentAnalytics?.maneuvers
    .filter((maneuver) => maneuver.satelliteId === selected.id && maneuver.type === 'BURN')
    .map((maneuver) => ({ maneuver, end: new Date(maneuver.endTime).getTime() }))
    .filter(({ end }) => Number.isFinite(end) && end <= Date.now())
    .sort((left, right) => right.end - left.end)[0]?.maneuver;
  if (maneuverLabel) {
    maneuverLabel.textContent = latestManeuver
      ? `BURN · ${formatUtc(new Date(latestManeuver.endTime).getTime())} UTC`
      : 'NO RECENT BURN';
  }
}

export function initializeMissionPanels(): void {
  if (selectionBound) return;
  selectionBound = true;
  document.getElementById('satellite-select')?.addEventListener('change', renderSelectedObject);
  document.getElementById('global-alerts-button')?.addEventListener('click', () => {
    document.getElementById('Alerts-Events')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

export function updateMissionPanels(snapshot: visualSnapshot): void {
  const isInitial = currentSnapshot === null;
  currentSnapshot = snapshot;
  updateAlertSummary(snapshot.satellites);
  renderSelectedObject();

  snapshot.satellites.forEach((satellite) => {
    const previous = statusHistory.get(satellite.id);
    if (!isInitial && previous !== satellite.status && (satellite.status === 'WARNING' || satellite.status === 'CRITICAL')) {
      addMissionEvent({
        severity: satellite.status === 'CRITICAL' ? 'critical' : 'warning',
        message: `${satellite.id} status changed to ${satellite.status}`,
        satelliteId: satellite.id,
        timestamp: Date.now(),
      });
    }
    statusHistory.set(satellite.id, satellite.status);
  });
}

function maneuverKey(maneuver: ManeuverEvent, occurrence: number): string {
  return `${maneuver.satelliteId}:${maneuver.type}:${occurrence}`;
}

export function updateMissionAnalytics(snapshot: AnalyticsSnapshot): void {
  currentAnalytics = snapshot;
  renderSelectedObject();

  const sorted = [...(snapshot.maneuvers ?? [])].sort((left, right) => left.startTime.localeCompare(right.startTime));
  const occurrenceBySatellite = new Map<string, number>();
  sorted.forEach((maneuver) => {
    const occurrence = occurrenceBySatellite.get(maneuver.satelliteId) ?? 0;
    occurrenceBySatellite.set(maneuver.satelliteId, occurrence + 1);
    const key = maneuverKey(maneuver, occurrence);
    if (analyticsSeeded && !seenManeuvers.has(key) && maneuver.type === 'BURN') {
      addMissionEvent({
        severity: 'info',
        message: `New burn scheduled · ${maneuver.satelliteId}`,
        satelliteId: maneuver.satelliteId,
        timestamp: Date.now(),
      });
    }
    seenManeuvers.add(key);
  });

  const avoided = snapshot.debrisAvoided ?? 0;
  if (analyticsSeeded && previousDebrisAvoided !== null && avoided > previousDebrisAvoided) {
    const count = avoided - previousDebrisAvoided;
    addMissionEvent({
      severity: 'healthy',
      message: `${count} debris avoidance${count === 1 ? '' : 's'} recorded`,
      timestamp: Date.now(),
    });
  }
  previousDebrisAvoided = avoided;
  analyticsSeeded = true;
}
