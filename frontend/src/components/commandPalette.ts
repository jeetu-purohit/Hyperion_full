import 'ninja-keys';
import { Focus, Map, Satellite, createElement } from 'lucide';
import type { satelliteInformation } from '../dataPipeline/apiClient';

type CommandAction = {
  id: string;
  title: string;
  section: string;
  keywords?: string;
  icon?: string;
  handler: () => void;
};

type NinjaKeysElement = HTMLElement & {
  data: CommandAction[];
  placeholder: string;
  openHotkey: string;
  noAutoLoadMdIcons: boolean;
  open: () => void;
  close: () => void;
};

type CommandPaletteControls = {
  toggleMapView: () => void;
  focusPanel: (panelId: string) => void;
};

const panels = [
  ['Ground-Track', 'Global Orbital Tracker'],
  ['Polar-Chart', 'Conjunction Proximity'],
  ['Selected-Object', 'Selected Object'],
  ['Alerts-Events', 'Alerts & Events'],
  ['Maneuver-Timeline', 'Maneuver Scheduler'],
  ['Heatmaps', 'Fleet Fuel & Efficiency'],
] as const;

function iconMarkup(icon: typeof Satellite): string {
  const svg = createElement(icon, { 'aria-hidden': 'true' });
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('class', 'command-icon');
  return svg.outerHTML;
}

function selectSatellite(id: string): void {
  const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
  if (!select || ![...select.options].some((option) => option.value === id)) return;
  select.value = id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  document.querySelector<HTMLElement>(`.fuel-item[data-satellite-id="${CSS.escape(id)}"]`)
    ?.scrollIntoView({ block: 'nearest' });
}

export function initializeCommandPalette(controls: CommandPaletteControls): (satellites: satelliteInformation[]) => void {
  const palette = document.querySelector('ninja-keys') as NinjaKeysElement | null;
  if (!palette) return () => undefined;

  palette.placeholder = 'Search satellites, panels, or commands…';
  palette.openHotkey = 'cmd+k,ctrl+k';
  palette.noAutoLoadMdIcons = true;
  palette.setAttribute('aria-label', 'Hyperion command palette');
  palette.setAttribute('role', 'dialog');
  palette.setAttribute('aria-modal', 'true');
  palette.setAttribute('aria-hidden', 'true');

  const nativeOpen = palette.open.bind(palette);
  const nativeClose = palette.close.bind(palette);
  palette.open = () => {
    nativeOpen();
    palette.setAttribute('aria-hidden', 'false');
  };
  palette.close = () => {
    nativeClose();
    palette.setAttribute('aria-hidden', 'true');
  };

  document.getElementById('command-palette-button')?.addEventListener('click', () => palette.open());

  const staticActions: CommandAction[] = [
    {
      id: 'toggle-tracker-view', title: 'Toggle tracker view · 2D Map / 3D Globe', section: 'TRACKER',
      keywords: 'map globe view switch', icon: iconMarkup(Map), handler: controls.toggleMapView,
    },
    ...panels.map(([panelId, title]): CommandAction => ({
      id: `focus-${panelId}`, title: `Toggle focus · ${title}`, section: 'PANELS',
      keywords: `maximize restore focus ${title}`, icon: iconMarkup(Focus), handler: () => controls.focusPanel(panelId),
    })),
  ];

  return (satellites) => {
    const satelliteActions = satellites.map((satellite): CommandAction => ({
      id: `select-${satellite.id}`,
      title: `Select ${satellite.id}`,
      section: 'SATELLITES',
      keywords: `${satellite.id.replace(/^SAT-/, '')} ${satellite.status} satellite orbit`,
      icon: iconMarkup(Satellite),
      handler: () => selectSatellite(satellite.id),
    }));
    palette.data = [...staticActions, ...satelliteActions];
  };
}
