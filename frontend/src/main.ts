import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import '@fontsource/rajdhani/latin-600.css';
import '@fontsource/rajdhani/latin-700.css';
import { animate } from 'motion';
import { Bell, Cpu, Database, Orbit, Radio, Search, createIcons } from 'lucide';
import updateClock from './utility/clock';
import fullScreen from './utility/fullScreen';
import { pixiInit } from './components/renderer';
import { initWasmCore } from './dataPipeline/wasm_loader'; 
import { initializeTelemetryStream } from './dataPipeline/telemetryStream';
import { 
  initBullseyeChart, initEfficiencyChart, initGanttChart,
  setupChartSubscriptions, setupAnalyticsSubscriptions 
} from './components/charts';
import { createState , createAnalyticsState } from './dataPipeline/stateManagement';
import { initializeKpiSparklines, updateAnalyticsKpis, updateFleetKpis } from './components/kpi';
import { initializeMissionPanels, updateMissionAnalytics, updateMissionPanels } from './components/missionPanels';
import { initializeCommandPalette } from './components/commandPalette';
import { subscribeSnapshotFetchStatus } from './dataPipeline/apiClient';
import type { visualSnapshot } from './dataPipeline/apiClient';

createIcons({ icons: { Bell, Cpu, Database, Orbit, Radio, Search } });
setInterval(updateClock, 1000);
updateClock();
initializeKpiSparklines();
initializeMissionPanels();
fullScreen();

function setStatusChip(chipId: string, labelId: string, state: string, label: string, description: string): void {
    const chip = document.getElementById(chipId);
    const chipLabel = document.getElementById(labelId);
    if (!chip) return;
    chip.classList.remove('is-healthy', 'is-warning', 'is-critical', 'is-connecting', 'is-offline');
    chip.classList.add(`is-${state}`);
    chip.setAttribute('aria-label', description);
    chip.title = description;
    if (chipLabel) chipLabel.textContent = label;
}

let fpsFrames = 0;
let fpsWindowStart = performance.now();
let hasVisualSnapshot = false;
function markRenderFrame(): void {
    fpsFrames += 1;
    const now = performance.now();
    if (now - fpsWindowStart < 1000) return;
    const fps = Math.round(fpsFrames * 1000 / (now - fpsWindowStart));
    const fpsElement = document.getElementById('fps-counter');
    if (fpsElement) {
        fpsElement.textContent = `${fps} FPS`;
        fpsElement.classList.remove('is-idle', 'is-good', 'is-warn', 'is-crit');
        fpsElement.classList.add(fps >= 100 ? 'is-good' : fps >= 60 ? 'is-warn' : 'is-crit');
        fpsElement.setAttribute('aria-label', `Rendering frame rate: ${fps} frames per second`);
    }
    fpsFrames = 0;
    fpsWindowStart = now;
}

subscribeSnapshotFetchStatus(({ ok, latencyMs }) => {
    setStatusChip('api-chip', 'api-status-label', ok ? 'healthy' : 'warning', ok ? 'ONLINE' : 'FALLBACK',
        ok ? 'API status: online' : 'API status: backend unavailable, fallback snapshot active');
    const latency = document.getElementById('footer-latency');
    if (latency) latency.textContent = `${Math.round(latencyMs)} ms`;
});


async function bootstrap(): Promise<void> {
    console.log("Booting Command Center...");

    // 1. Load the Rust Engine
    setStatusChip('engine-chip', 'engine-status-label', 'connecting', 'INIT', 'Engine status: initializing');
    let wasmCore: Awaited<ReturnType<typeof initWasmCore>>;
    try {
        wasmCore = await initWasmCore();
        setStatusChip('engine-chip', 'engine-status-label', 'healthy', 'READY', 'Engine status: ready');
    } catch (error) {
        console.error('Unable to initialize Hyperion engine', error);
        setStatusChip('engine-chip', 'engine-status-label', 'critical', 'FAULT', 'Engine status: initialization failed');
        return;
    }
    
    // 2. Initialize the UI with the shared memory
    const pixiApp = await pixiInit(wasmCore.sharedMemory, wasmCore.computeMercator, markRenderFrame);
    if (!pixiApp) return;

    const mapContainer = document.getElementById('pixi-container');
    const globeContainer = document.getElementById('globe-container');
    const mapMode2d = document.getElementById('map-mode-2d') as HTMLButtonElement | null;
    const mapMode3d = document.getElementById('map-mode-3d') as HTMLButtonElement | null;
    const mapProjection = document.getElementById('map-projection');
    let currentSnapshot: visualSnapshot | null = null;
    let globeView: {
        setSnapshot: (snapshot: visualSnapshot) => void;
        setSelectedSatellite: (id: string) => void;
        setVisible: (visible: boolean) => void;
    } | null = null;
    let globeLoad: Promise<void> | null = null;
    const setModeButtonState = (is3d: boolean) => {
        mapMode2d?.classList.toggle('is-active', !is3d);
        mapMode3d?.classList.toggle('is-active', is3d);
        mapMode2d?.setAttribute('aria-pressed', String(!is3d));
        mapMode3d?.setAttribute('aria-pressed', String(is3d));
    };
    const showMap = () => {
        globeView?.setVisible(false);
        if (globeContainer) globeContainer.hidden = true;
        if (mapContainer) mapContainer.hidden = false;
        fpsFrames = 0;
        fpsWindowStart = performance.now();
        pixiApp.setVisible(true);
        setModeButtonState(false);
        if (mapProjection) mapProjection.textContent = 'WEB MERCATOR · 2D';
    };
    const showGlobe = async () => {
        if (!globeContainer || !mapContainer) return;
        if (!globeView) {
            if (!globeLoad) {
                mapMode3d?.setAttribute('aria-busy', 'true');
                globeLoad = import('./components/globeView').then(({ initializeGlobeView }) => {
                    globeView = initializeGlobeView(globeContainer, pixiApp.getGlobeTexture(), (id) => {
                        const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
                        if (select && [...select.options].some((option) => option.value === id)) {
                            select.value = id;
                            select.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                    });
                    if (currentSnapshot) globeView.setSnapshot(currentSnapshot);
                    const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
                    if (select?.value) globeView.setSelectedSatellite(select.value);
                }).catch((error) => {
                    console.error('Unable to load the local 3D globe module', error);
                    globeLoad = null;
                    mapMode3d?.setAttribute('aria-pressed', 'false');
                    return;
                }).finally(() => mapMode3d?.removeAttribute('aria-busy'));
            }
            await globeLoad;
            if (!globeView) return;
        }
        pixiApp.setVisible(false);
        mapContainer.hidden = true;
        globeContainer.hidden = false;
        globeView.setVisible(true);
        setModeButtonState(true);
        if (mapProjection) mapProjection.textContent = 'ORTHOGRAPHIC · 3D GLOBE';
    };
    mapMode2d?.addEventListener('click', showMap);
    mapMode3d?.addEventListener('click', () => { void showGlobe(); });
    const updateCommandPalette = initializeCommandPalette({
        toggleMapView: () => {
            if (mapMode3d?.getAttribute('aria-pressed') === 'true') mapMode2d?.click();
            else mapMode3d?.click();
        },
        focusPanel: (panelId) => document.querySelector<HTMLElement>(`#${CSS.escape(panelId)} .MaxBtn`)?.click(),
    });
    document.getElementById('satellite-select')?.addEventListener('change', (event) => {
        const select = event.currentTarget as HTMLSelectElement;
        globeView?.setSelectedSatellite(select.value);
    });

    // 3. Setup Telemetry Pipeline
    const telemetry = initializeTelemetryStream(
        wasmCore.sharedMemory, 
        wasmCore.stride,
        (count) => {
            // Tell Rust to do the math using the original Map Image dimensions!
            wasmCore.computeMercator(count, pixiApp.mapWidth, pixiApp.mapHeight);
            // Tell Pixi to draw the new coordinates
            pixiApp.renderFrame(count);
        }
    );

    telemetry.connect();
    let demoModeActive = false;
    window.setInterval(() => {
        const state = telemetry.isConnected() ? 'healthy' : demoModeActive ? 'warning' : 'offline';
        const label = state === 'healthy' ? 'LIVE' : state === 'warning' ? 'DEMO' : 'OFFLINE';
        const description = state === 'healthy' ? 'Telemetry WebSocket: live' : state === 'warning'
            ? 'Telemetry WebSocket: local demo data active' : 'Telemetry WebSocket: offline';
        setStatusChip('ws-chip', 'ws-status-label', state, label, description);
    }, 500);

    // 4. TEST MODE: If WebSocket fails to connect after 2 seconds, simulate data
    setTimeout(() => {
        if (!telemetry.isConnected() && !hasVisualSnapshot) {
            console.warn("No WebSocket connection. Starting Local Demo Mode...");
            demoModeActive = true;
            localFallBack(wasmCore.sharedMemory, wasmCore.computeMercator, pixiApp);
        }
    }, 5000);

    // 1. Target the canvas elements in your HTML
    initBullseyeChart('bullseye-canvas');
    initEfficiencyChart('efficiency-canvas'); // Make sure to add this ID to your HTML
    initGanttChart('timeline-canvas'); // Make sure to add this ID to your HTML

    const panels = [...document.querySelectorAll<HTMLElement>('#main-container > .panel')];
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      panels.forEach((panel, index) => {
        animate(panel, { opacity: [0, 1], y: [8, 0] }, {
          duration: 0.22,
          delay: index * 0.04,
          ease: 'easeOut',
        });
      });
    }

    const stateStore = createState();
  setupChartSubscriptions(stateStore);
  stateStore.subscribe((snapshot) => {
    updateCommandPalette(snapshot.satellites);
    hasVisualSnapshot = true;
    document.getElementById('dashboard')?.classList.remove('is-loading');
    currentSnapshot = snapshot;
    pixiApp.renderSnapshot(snapshot);
    globeView?.setSnapshot(snapshot);
  });
  stateStore.subscribe(updateFleetKpis);
  stateStore.subscribe(updateMissionPanels);
  stateStore.subscribe((snapshot) => {
    const time = document.getElementById('footer-snapshot');
    const objects = document.getElementById('footer-objects');
    if (time) {
        const timestamp = new Date(snapshot.timestamp);
        time.textContent = `${timestamp.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
    }
    if (objects) objects.textContent = String(snapshot.satellites.length + snapshot.debris_cloud.length);
  });
  stateStore.start();

  // Slow Pipeline (3s) - Powers Historical Line Chart & Gantt
  const analyticsStore = createAnalyticsState();
  setupAnalyticsSubscriptions(analyticsStore);
  analyticsStore.subscribe(updateAnalyticsKpis);
  analyticsStore.subscribe(updateMissionAnalytics);
  analyticsStore.start();
}

// LOCAL fallBack if websocket fails 
function localFallBack(sharedMem: Float64Array, computeMercator: Function, pixiApp: any) {
    const ENTITIES = 1000;
    const STRIDE = 7;   

    // Orbital params per entity: [inclination, angularSpeed, phase, raan (lon offset)]
    const orbitParams = new Float64Array(ENTITIES * 4);

    for (let i = 0; i < ENTITIES; i++) {
        const base = i * STRIDE;
        const oBase = i * 4;

        sharedMem[base + 0] = i; // ID
        // sharedMem[base + 3] = 400 + Math.random() * 600; // Altitude

        const isSatellite = i < 200; // give more active satellite 
        sharedMem[base + 6] = isSatellite ? 1.0 : 0.0;

        let inc, speed, phase, raan;
        const rand = Math.random();

        // --- ORBITAL CLUSTERING FOR REALISM ---
        if (rand < 0.05) {
            // 1. GEOSTATIONARY RING (~5%): Zero inclination, matches Earth rotation. 
            // Creates a beautiful static ring of debris on the equator.
            inc = (Math.random() * 2) * (Math.PI / 180);
            speed = 0.1; // Matches earth rotation speed
            phase = Math.random() * Math.PI * 2;
            raan = Math.random() * 360;
        } else if (rand < 0.35) {
            // 2. SUN-SYNCHRONOUS ORBIT (~30%): Almost polar.
            // Creates dense vertical traffic moving steadily across the map.
            inc = (98.2 + (Math.random() - 0.5) * 2) * (Math.PI / 180);
            speed = 0.3 + Math.random() * 0.1; 
            phase = Math.random() * Math.PI * 2;
            raan = Math.random() * 360;
        } else if (rand < 0.50) {
            // 3. COLLISION CLOUD (~15%): E.g., The Cosmos/Iridium debris field.
            // Same orbital plane, just spread out along the path. Looks like a trailing swarm.
            inc = 86.4 * (Math.PI / 180); 
            speed = 0.45 + (Math.random() - 0.5) * 0.03;
            phase = Math.random() * Math.PI * 2;
            raan = 120.0 + (Math.random() - 0.5) * 5; // Tightly packed longitude node
        } else {
            // 4. STANDARD LEO (~50%): Varied inclinations and speeds.
            inc = (Math.random() * 80 + 10) * (Math.PI / 180);
            speed = 0.5 + Math.random() * 0.3;
            phase = Math.random() * Math.PI * 2;
            raan = Math.random() * 360;
        }

        // Make Active Satellites prominent (e.g., ISS orbit at 51.6 degrees)
        if (isSatellite) {
            inc = 51.6 * (Math.PI / 180);
            speed = 0.7; // Slightly faster to stand out
        }

        orbitParams[oBase + 0] = inc;
        orbitParams[oBase + 1] = speed;
        orbitParams[oBase + 2] = phase;
        orbitParams[oBase + 3] = raan;
    }

    let time = 0;

    // Lower these to slow down the entire simulation without breaking the math
    const SIM_SPEED_MULTIPLIER = 0.002; 
    const EARTH_ROTATION_SPEED = 0.05; 

    function animate() {
        time += 1;

        for (let i = 0; i < ENTITIES; i++) {
            const base = i * STRIDE;
            const oBase = i * 4;

            const inc = orbitParams[oBase + 0];
            const speed = orbitParams[oBase + 1] * SIM_SPEED_MULTIPLIER;
            const phase = orbitParams[oBase + 2];
            const raan = orbitParams[oBase + 3];

            // Current angle of the object in its orbital plane
            const theta = phase + time * speed;

            // 1. Latitude: Standard sinusoidal projection
            const lat = Math.asin(Math.sin(inc) * Math.sin(theta)) * (180 / Math.PI);

            // 2. Longitude: The atan2 equation creates the realistic 'S' curve ground track
            let lon = Math.atan2(Math.cos(inc) * Math.sin(theta), Math.cos(theta)) * (180 / Math.PI);

            // Apply the Right Ascension offset and subtract Earth's rotation to create westward drift
            lon = lon + raan - (time * EARTH_ROTATION_SPEED * SIM_SPEED_MULTIPLIER);

            // Safely wrap longitude to strictly stay within -180 to 180 (avoids Mercator snapping)
            lon = ((lon + 540) % 360) - 180;

            sharedMem[base + 1] = lat;
            sharedMem[base + 2] = lon;
        }

        // Execute the heavy WASM math and draw the frame
        computeMercator(ENTITIES, pixiApp.mapWidth, pixiApp.mapHeight);
        pixiApp.renderFrame(ENTITIES);

        requestAnimationFrame(animate);
    }

    animate();
}

bootstrap();
