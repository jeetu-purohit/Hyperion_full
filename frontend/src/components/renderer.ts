import { Application, Assets, Container, Graphics, Rectangle, Sprite, Text, Texture } from 'pixi.js';
import { GlowFilter } from 'pixi-filters/glow';
import { AdvancedBloomFilter } from 'pixi-filters/advanced-bloom';
import { KawaseBlurFilter } from 'pixi-filters/kawase-blur';
import type { visualSnapshot } from '../dataPipeline/apiClient';

// The WASM buffer contract is [id, lat, lon, alt, x, y, type]. Keep this stride
// and the single shared buffer as the source for both WebSocket and REST frames.
const ENTITY_STRIDE = 7;
const MAX_ENTITIES = 25_000;
const CRITICAL_PULSE_POOL_SIZE = 8;
const MAX_TEXTURE_WIDTH = 4096;
const TRACK_LENGTH = 90;
const COVERAGE_RADIUS_KM = 500;

type EntityCategory = 'satellite' | 'warning' | 'critical' | 'debris';
type TrackPoint = { lat: number; lon: number; at: number };
type ComputeMercator = (count: number, width: number, height: number) => void;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function makeDuoToneMap(source: CanvasImageSource, sourceWidth: number, sourceHeight: number): HTMLCanvasElement {
  const scale = Math.min(1, MAX_TEXTURE_WIDTH / sourceWidth);
  const width = Math.max(2, Math.round(sourceWidth * scale));
  const height = Math.max(2, Math.round(sourceHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Unable to create map recolor canvas');
  context.drawImage(source, 0, 0, width, height);

  const image = context.getImageData(0, 0, width, height);
  const original = new Uint8ClampedArray(image.data);
  const land = new Uint8Array(width * height);
  for (let pixel = 0, i = 0; pixel < land.length; pixel++, i += 4) {
    const luminance = 0.2126 * original[i] + 0.7152 * original[i + 1] + 0.0722 * original[i + 2];
    land[pixel] = Math.round(clamp((250 - luminance) / 22, 0, 1) * 255);
  }

  for (let y = 0, pixel = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, pixel++, i += 4) {
      const coverage = land[pixel] / 255;
      const isCoast = coverage > 0.18 && (
        (x > 0 && land[pixel - 1] < 32) ||
        (x + 1 < width && land[pixel + 1] < 32) ||
        (y > 0 && land[pixel - width] < 32) ||
        (y + 1 < height && land[pixel + width] < 32)
      );
      const ocean: [number, number, number] = [7, 17, 29];
      const ground: [number, number, number] = [17, 34, 47];
      const coast: [number, number, number] = [38, 68, 82];
      const blend = isCoast ? 1 : coverage;
      const target = isCoast ? coast : ground;
      image.data[i] = Math.round(ocean[0] + (target[0] - ocean[0]) * blend);
      image.data[i + 1] = Math.round(ocean[1] + (target[1] - ocean[1]) * blend);
      image.data[i + 2] = Math.round(ocean[2] + (target[2] - ocean[2]) * blend);
      image.data[i + 3] = original[i + 3];
      // The source's small credit is burned into the image over the lower-right ocean.
      if (x > width * 0.82 && y > height * 0.95
        && original[i] < 90 && original[i + 1] < 90 && original[i + 2] < 90) {
        image.data[i] = ocean[0];
        image.data[i + 1] = ocean[1];
        image.data[i + 2] = ocean[2];
      }
    }
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function makeAtlas(): { texture: Texture; frames: Record<EntityCategory, Texture> } {
  const cell = 40;
  const canvas = document.createElement('canvas');
  canvas.width = cell * 4;
  canvas.height = cell;
  const context = canvas.getContext('2d')!;

  const drawSatellite = (cx: number, color: string, core: string, radius = 18) => {
    const gradient = context.createRadialGradient(cx, 20, 2, cx, 20, radius);
    gradient.addColorStop(0, `${color}88`);
    gradient.addColorStop(0.45, `${color}38`);
    gradient.addColorStop(1, `${color}00`);
    context.fillStyle = gradient;
    context.beginPath(); context.arc(cx, 20, radius, 0, Math.PI * 2); context.fill();
    context.strokeStyle = `${color}e8`; context.lineWidth = 1.5;
    context.beginPath(); context.arc(cx, 20, 6, 0, Math.PI * 2); context.stroke();
    context.fillStyle = core; context.beginPath(); context.arc(cx, 20, 3.3, 0, Math.PI * 2); context.fill();
  };
  drawSatellite(20, '#22d3ee', '#e2fcff');
  drawSatellite(60, '#fbbf24', '#fff3c4');
  drawSatellite(100, '#f87171', '#fff0f0');

  const debris = context.createRadialGradient(140, 20, 0, 140, 20, 7);
  debris.addColorStop(0, 'rgba(148, 163, 184, .48)');
  debris.addColorStop(1, 'rgba(148, 163, 184, 0)');
  context.fillStyle = debris; context.beginPath(); context.arc(140, 20, 7, 0, Math.PI * 2); context.fill();
  context.fillStyle = 'rgba(183, 199, 215, .55)'; context.beginPath(); context.arc(140, 20, 1.7, 0, Math.PI * 2); context.fill();

  const atlas = Texture.from(canvas);
  const frames = {} as Record<EntityCategory, Texture>;
  (['satellite', 'warning', 'critical', 'debris'] as EntityCategory[]).forEach((category, index) => {
    frames[category] = new Texture({ source: atlas.source, frame: new Rectangle(index * cell, 0, cell, cell) });
  });
  return { texture: atlas, frames };
}

function mercatorY(lat: number, height: number): number {
  const clampedLat = clamp(lat, -85.051129, 85.051129) * Math.PI / 180;
  return height * (1 - Math.log(Math.tan(Math.PI / 4 + clampedLat / 2)) / Math.PI) / 2;
}

function mercatorLatitude(y: number, height: number): number {
  return Math.atan(Math.sinh(Math.PI * (1 - 2 * y / height))) * 180 / Math.PI;
}

export async function pixiInit(sharedMemory: Float64Array, computeMercator: ComputeMercator, onRenderFrame: () => void = () => {}) {
  const container = document.getElementById('pixi-container');
  if (!container) return;

  const app = new Application();
  await app.init({
    resizeTo: container,
    antialias: false,
    resolution: window.devicePixelRatio || 1,
    autoDensity: true,
    preference: 'webgl',
    backgroundColor: 0x07111d,
  });
  app.ticker.maxFPS = 60;
  container.appendChild(app.canvas);
  app.canvas.setAttribute('aria-label', 'Global orbital map showing satellites and debris');

  const originalTexture = await Assets.load<Texture>('/mercator_map3.png');
  const originalResource = originalTexture.source.resource as CanvasImageSource;
  const mapCanvas = makeDuoToneMap(originalResource, originalTexture.width, originalTexture.height);
  const mapTexture = Texture.from(mapCanvas);
  mapTexture.source.scaleMode = 'linear';
  const mapWidth = mapCanvas.width;
  const mapHeight = mapCanvas.height;
  const mapSprite = new Sprite(mapTexture);
  mapSprite.anchor.set(0.5);
  app.stage.addChild(mapSprite);

  const mapSpace = new Container();
  app.stage.addChild(mapSpace);

  const graticule = new Graphics();
  mapSpace.addChild(graticule);
  const nightShadow = new Graphics();
  nightShadow.filters = [new KawaseBlurFilter({ strength: 5, quality: 2 })];
  nightShadow.filterArea = new Rectangle(0, 0, mapWidth, mapHeight);
  mapSpace.addChild(nightShadow);
  const terminatorLine = new Graphics();
  mapSpace.addChild(terminatorLine);

  const nominalLayer = new Container();
  const warningLayer = new Container();
  const criticalLayer = new Container();
  const criticalPulseLayer = new Container();
  const debrisLayer = new Container();
  const selectedOverlay = new Graphics();
  mapSpace.addChild(nominalLayer, warningLayer, criticalLayer, criticalPulseLayer, debrisLayer, selectedOverlay);
  nominalLayer.filters = [new GlowFilter({ color: 0x22d3ee, distance: 9, outerStrength: 1.15, quality: 0.1, alpha: 0.55 })];
  warningLayer.filters = [new GlowFilter({ color: 0xfbbf24, distance: 8, outerStrength: 1.05, quality: 0.1, alpha: 0.5 })];
  criticalLayer.filters = [
    new GlowFilter({ color: 0xf87171, distance: 10, outerStrength: 1.25, quality: 0.1, alpha: 0.6 }),
    new AdvancedBloomFilter({ threshold: 0.7, bloomScale: 0.45, brightness: 1.05, blur: 2, quality: 2 }),
  ];
  criticalPulseLayer.filters = [new GlowFilter({ color: 0xf87171, distance: 12, outerStrength: 1.3, quality: 0.1, alpha: 0.58 })];
  for (const layer of [nominalLayer, warningLayer, criticalLayer, criticalPulseLayer, debrisLayer]) {
    layer.filterArea = new Rectangle(0, 0, mapWidth, mapHeight);
  }

  const atlas = makeAtlas();
  const pool: Sprite[] = new Array(MAX_ENTITIES);
  const categories: (EntityCategory | null)[] = new Array(MAX_ENTITIES).fill(null);
  const layerByCategory: Record<EntityCategory, Container> = {
    satellite: nominalLayer, warning: warningLayer, critical: criticalLayer, debris: debrisLayer,
  };
  for (let index = 0; index < MAX_ENTITIES; index++) {
    const sprite = new Sprite(atlas.frames.debris);
    sprite.anchor.set(0.5);
    sprite.visible = false;
    debrisLayer.addChild(sprite);
    pool[index] = sprite;
    categories[index] = 'debris';
  }
  const criticalPulseSprites = Array.from({ length: CRITICAL_PULSE_POOL_SIZE }, () => {
    const sprite = new Sprite(atlas.frames.critical);
    sprite.anchor.set(0.5);
    sprite.visible = false;
    criticalPulseLayer.addChild(sprite);
    return sprite;
  });
  const criticalTargets: { x: number; y: number }[] = [];

  const labelStyle = { fontFamily: 'JetBrains Mono, monospace', fontSize: 10, fill: 0x9bb0c0, alpha: 0.66 };
  const gridLabels: Text[] = [];
  for (let lon = -150; lon <= 180; lon += 30) {
    const label = new Text({ text: `${Math.abs(lon)}°${lon < 0 ? 'W' : lon > 0 ? 'E' : ''}`, style: labelStyle });
    label.anchor.set(0.5, 0);
    app.stage.addChild(label);
    gridLabels.push(label);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const label = new Text({ text: `${Math.abs(lat)}°${lat < 0 ? 'S' : lat > 0 ? 'N' : ''}`, style: labelStyle });
    label.anchor.set(0, 0.5);
    app.stage.addChild(label);
    gridLabels.push(label);
  }
  const selectedLabel = new Text({
    text: '',
    style: { fontFamily: 'JetBrains Mono, monospace', fontSize: 11, fontWeight: 'bold', fill: 0xcafaff, stroke: { color: 0x06111e, width: 3 } },
  });
  selectedLabel.anchor.set(0.5, 1);
  app.stage.addChild(selectedLabel);

  function drawGraticule(scale: number): void {
    graticule.clear();
    const screenWidth = Math.max(1, 1.2 / scale);
    for (let lat = -60; lat <= 60; lat += 30) {
      const y = mercatorY(lat, mapHeight);
      graticule.moveTo(0, y);
      graticule.lineTo(mapWidth, y);
      graticule.stroke({ color: 0x8ca9bb, alpha: lat === 0 ? 0.17 : 0.11, width: screenWidth });
    }
    for (let lon = -180; lon <= 180; lon += 30) {
      const x = (lon + 180) / 360 * mapWidth;
      graticule.moveTo(x, 0);
      graticule.lineTo(x, mapHeight);
      graticule.stroke({ color: 0x8ca9bb, alpha: 0.11, width: screenWidth });
    }
  }

  let currentScale = 1;
  function placeScreenLabels(): void {
    const scale = currentScale;
    const offsetX = (app.screen.width - mapWidth * scale) / 2;
    const offsetY = (app.screen.height - mapHeight * scale) / 2;
    let cursor = 0;
    for (let lon = -150; lon <= 180; lon += 30) {
      const x = offsetX + (lon + 180) / 360 * mapWidth * scale;
      gridLabels[cursor++].position.set(x, offsetY + 38);
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      const y = offsetY + mercatorY(lat, mapHeight) * scale;
      gridLabels[cursor++].position.set(offsetX + 4, y);
    }
  }

  function updateTerminator(): void {
    const now = new Date();
    const dayOfYear = Math.floor((now.getTime() - new Date(now.getFullYear(), 0, 0).getTime()) / 86400000);
    const gamma = (2 * Math.PI / 365) * (dayOfYear - 1 + (now.getUTCHours() - 12) / 24);
    let declination = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
      - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma);
    if (Math.abs(declination) < 0.00001) declination = 0.00001;
    const timeOffset = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600 - 12;
    const subsolarLon = -timeOffset * 15 * Math.PI / 180;
    const points: number[] = [];
    for (let lon = -180; lon <= 180; lon += 1) {
      const lonRad = lon * Math.PI / 180;
      const latitude = Math.atan(-Math.cos(lonRad - subsolarLon) / Math.tan(declination)) * 180 / Math.PI;
      points.push((lon + 180) / 360 * mapWidth, mercatorY(latitude, mapHeight));
    }
    const winterEdge = declination > 0 ? mapHeight : 0;
    nightShadow.clear();
    nightShadow.poly([...points, mapWidth, winterEdge, 0, winterEdge]);
    nightShadow.fill({ color: 0x020914, alpha: 0.58 });
    terminatorLine.clear();
    terminatorLine.moveTo(points[0], points[1]);
    for (let point = 2; point < points.length; point += 2) terminatorLine.lineTo(points[point], points[point + 1]);
    terminatorLine.stroke({ color: 0x3b82a2, alpha: 0.22, width: 1.1 / currentScale });
  }
  updateTerminator();
  window.setInterval(updateTerminator, 60_000);

  const utcReadout = document.getElementById('map-utc');
  const pointerReadout = document.getElementById('map-coordinate');
  const updateUtc = () => {
    if (utcReadout) utcReadout.textContent = new Date().toLocaleTimeString('en-GB', {
      timeZone: 'UTC', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
    }) + ' UTC';
  };
  updateUtc();
  window.setInterval(updateUtc, 1000);

  const history: TrackPoint[] = [];
  let selectedId = '';
  let latestSnapshot: visualSnapshot | null = null;
  let previousTimestamp = '';

  function selectFromSnapshot(id: string): visualSnapshot['satellites'][number] | undefined {
    return latestSnapshot?.satellites.find((satellite) => satellite.id === id);
  }

  function drawSelection(): void {
    selectedOverlay.clear();
    selectedLabel.text = '';
    const selected = selectFromSnapshot(selectedId);
    if (!selected) return;
    const worldX = (selected.lon + 180) / 360 * mapWidth;
    const worldY = mercatorY(selected.lat, mapHeight);
    const latCos = Math.max(0.15, Math.cos(selected.lat * Math.PI / 180));
    const radiusX = COVERAGE_RADIUS_KM / (111.32 * latCos);
    const radiusY = COVERAGE_RADIUS_KM / 111.32;
    selectedOverlay.ellipse(worldX, worldY, radiusX / 360 * mapWidth, radiusY / 170.1022 * mapHeight);
    selectedOverlay.stroke({ color: 0x66e7f4, alpha: 0.5, width: 1.5 / currentScale });

    for (let index = 1; index < history.length; index++) {
      const from = history[index - 1];
      const to = history[index];
      if (Math.abs(to.lon - from.lon) > 180) continue;
      const age = index / Math.max(1, history.length - 1);
      selectedOverlay.moveTo((from.lon + 180) / 360 * mapWidth, mercatorY(from.lat, mapHeight));
      selectedOverlay.lineTo((to.lon + 180) / 360 * mapWidth, mercatorY(to.lat, mapHeight));
      selectedOverlay.stroke({ color: 0x5de7f5, alpha: 0.08 + age * 0.58, width: (0.8 + age * 1.3) / currentScale });
    }

    const offsetX = (app.screen.width - mapWidth * currentScale) / 2;
    const offsetY = (app.screen.height - mapHeight * currentScale) / 2;
    selectedLabel.text = selected.id;
    selectedLabel.position.set(
      offsetX + worldX * currentScale,
      offsetY + worldY * currentScale - 10,
    );
  }

  function getCategory(type: number): EntityCategory {
    if (type === 3) return 'critical';
    if (type === 2) return 'warning';
    if (type === 1) return 'satellite';
    return 'debris';
  }

  let lastCount = 0;
  function renderFrame(entityCount: number): void {
    const count = Math.min(Math.floor(entityCount), MAX_ENTITIES);
    criticalTargets.length = 0;
    for (let index = 0; index < count; index++) {
      const offset = index * ENTITY_STRIDE;
      const type = sharedMemory[offset + 6];
      const category = getCategory(type);
      const sprite = pool[index];
      if (categories[index] !== category) {
        layerByCategory[category].addChild(sprite);
        categories[index] = category;
      }
      sprite.texture = atlas.frames[category];
      sprite.x = sharedMemory[offset + 4];
      sprite.y = sharedMemory[offset + 5];
      sprite.alpha = category === 'critical' ? 0.78 + 0.22 * (0.5 + 0.5 * Math.sin(performance.now() / 230)) : 1;
      sprite.scale.set(category === 'debris' ? 0.55 : 1);
      sprite.visible = Number.isFinite(sprite.x) && Number.isFinite(sprite.y);
      if (category === 'critical' && criticalTargets.length < CRITICAL_PULSE_POOL_SIZE) {
        criticalTargets.push({ x: sprite.x, y: sprite.y });
      }
    }
    for (let index = count; index < lastCount; index++) pool[index].visible = false;
    lastCount = count;
  }

  function renderSnapshot(snapshot: visualSnapshot): void {
    latestSnapshot = snapshot;
    let count = 0;
    snapshot.satellites.slice(0, MAX_ENTITIES).forEach((satellite) => {
      if (count >= MAX_ENTITIES || !Number.isFinite(satellite.lat) || !Number.isFinite(satellite.lon)) return;
      const offset = count * ENTITY_STRIDE;
      sharedMemory[offset] = count;
      sharedMemory[offset + 1] = satellite.lat;
      sharedMemory[offset + 2] = satellite.lon;
      sharedMemory[offset + 3] = 0;
      sharedMemory[offset + 6] = satellite.status === 'CRITICAL' ? 3 : satellite.status === 'WARNING' ? 2 : 1;
      count++;
    });
    for (const debris of snapshot.debris_cloud) {
      if (count >= MAX_ENTITIES || !Number.isFinite(debris[1]) || !Number.isFinite(debris[2])) break;
      const offset = count * ENTITY_STRIDE;
      sharedMemory[offset] = count;
      sharedMemory[offset + 1] = debris[1];
      sharedMemory[offset + 2] = debris[2];
      sharedMemory[offset + 3] = debris[3];
      sharedMemory[offset + 6] = 0;
      count++;
    }
    computeMercator(count, mapWidth, mapHeight);
    renderFrame(count);

    const selectedOption = (document.getElementById('satellite-select') as HTMLSelectElement | null)?.value;
    const nextSelectedId = selectedOption || selectedId || snapshot.satellites[0]?.id || '';
    if (nextSelectedId !== selectedId) {
      selectedId = nextSelectedId;
      history.length = 0;
    }
    const point = selectFromSnapshot(selectedId);
    if (point && snapshot.timestamp !== previousTimestamp) {
      history.push({ lat: point.lat, lon: point.lon, at: Date.parse(snapshot.timestamp) || Date.now() });
      if (history.length > TRACK_LENGTH) history.splice(0, history.length - TRACK_LENGTH);
      previousTimestamp = snapshot.timestamp;
    }
    drawSelection();
  }

  const select = document.getElementById('satellite-select') as HTMLSelectElement | null;
  select?.addEventListener('change', () => {
    const next = select.value;
    if (next !== selectedId) {
      selectedId = next;
      history.length = 0;
      if (latestSnapshot && next) {
        const point = selectFromSnapshot(next);
        if (point) history.push({ lat: point.lat, lon: point.lon, at: Date.now() });
      }
    }
    drawSelection();
  });

  app.canvas.addEventListener('pointermove', (event) => {
    if (!pointerReadout) return;
    const rect = app.canvas.getBoundingClientRect();
    const offsetX = (app.screen.width - mapWidth * currentScale) / 2;
    const offsetY = (app.screen.height - mapHeight * currentScale) / 2;
    const x = (event.clientX - rect.left - offsetX) / currentScale;
    const y = (event.clientY - rect.top - offsetY) / currentScale;
    if (x < 0 || x > mapWidth || y < 0 || y > mapHeight) {
      pointerReadout.textContent = 'LAT — · LON —';
      return;
    }
    const lon = x / mapWidth * 360 - 180;
    const lat = mercatorLatitude(y, mapHeight);
    pointerReadout.textContent = `LAT ${lat >= 0 ? '+' : ''}${lat.toFixed(2)}° · LON ${lon >= 0 ? '+' : ''}${lon.toFixed(2)}°`;
  });
  app.canvas.addEventListener('pointerleave', () => {
    if (pointerReadout) pointerReadout.textContent = 'LAT — · LON —';
  });

  let lastWidth = 0;
  let lastHeight = 0;
  app.ticker.add(() => {
    onRenderFrame();
    const pulse = (Math.sin(performance.now() / 250) + 1) / 2;
    criticalPulseSprites.forEach((sprite, index) => {
      const target = criticalTargets[index];
      sprite.visible = !!target;
      if (!target) return;
      sprite.position.set(target.x, target.y);
      const size = 1.35 + pulse * 1.6;
      sprite.scale.set(size);
      sprite.alpha = 0.58 - pulse * 0.32;
    });
    if (app.screen.width === lastWidth && app.screen.height === lastHeight) return;
    mapSprite.x = app.screen.width / 2;
    mapSprite.y = app.screen.height / 2;
    // Contain the full equirectangular map in the wide hero, preserving coordinates.
    currentScale = Math.min(app.screen.width / mapWidth, app.screen.height / mapHeight);
    mapSprite.scale.set(currentScale);
    mapSpace.position.set(
      (app.screen.width - mapWidth * currentScale) / 2,
      (app.screen.height - mapHeight * currentScale) / 2,
    );
    mapSpace.scale.set(currentScale);
    drawGraticule(currentScale);
    lastWidth = app.screen.width;
    lastHeight = app.screen.height;
    placeScreenLabels();
    drawSelection();
  });
  const labelResizeObserver = new ResizeObserver(() => {
    placeScreenLabels();
    drawSelection();
  });
  labelResizeObserver.observe(container);

  function setVisible(visible: boolean): void {
    if (visible) app.ticker.start();
    else app.ticker.stop();
  }

  return { renderFrame, renderSnapshot, mapWidth, mapHeight, getGlobeTexture: () => mapCanvas.toDataURL('image/png'), setVisible };
}
