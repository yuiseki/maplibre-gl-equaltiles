import { addProtocol, GlobeControl, Map as MaplibreMap, NavigationControl, prewarm, setWorkerCount, setWorkerUrl, TerrainControl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { Protocol, shiftStyleZoom } from "../src/index.ts";
import { buildingsBundle, demBundle, equalTilesStyle, landcoverBundle, plusBundle } from "./style.ts";
import { linkTo } from "./switch.ts";

// maplibre-gl v6 under a bundler needs the worker URL, or it silently draws only the background.
setWorkerUrl(workerUrl);
// ?mlworkers=<n> sets MapLibre's own worker count (1 by default outside Safari).
const mlWorkers = new URLSearchParams(location.search).get("mlworkers");
if (mlWorkers) setWorkerCount(Number(mlWorkers));
// ?prewarm=1 starts MapLibre's own worker pool before the map is made (for the benchmark).
if (new URLSearchParams(location.search).get("prewarm") === "1") prewarm();

// The OSM base bundle stores "earth" (land) only down to order 9; finer tiles inherit it from there.
const params = new URLSearchParams(location.search);
// ?workers=0 builds tiles on the main thread (for comparison).
const workers = params.has("workers") ? Number(params.get("workers")) : undefined;
const bundle = params.get("bundle") ?? "https://tiles.equaltiles.org/osm-world-base-mlt";
const configuredOffset = params.has("orderoffset") ? Number(params.get("orderoffset")) : undefined;
const initialOffset = Number.isFinite(configuredOffset) ? configuredOffset : undefined;
const buildings = buildingsBundle(params);
const plus = plusBundle(params);
const landcover = landcoverBundle(params);
const dem = demBundle(params);
// Bundles load in turn: base map, then green areas and names, buildings, elevation. ?order=0 loads
// them all at once.
const order = params.get("order") !== "0";

// Below z6 the base bundle has no tiles of its own size: build those zooms from order 4, land only.
// Each building is stored whole in the tile holding its centroid, so building tiles read their neighbours.
// Tiles start nearest the screen centre first, ?parallel= at a time per bundle (default 8).
let mapForCenter: MaplibreMap | undefined;
const protocol = new Protocol({
  center: () => (mapForCenter ? mapForCenter.getCenter().toArray() as [number, number] : [0, 0]),
  ...(params.has("parallel") ? { parallelTiles: Number(params.get("parallel")) } : {}),
  // The HEALPix order is rounded down by default, as on the HEALPix page; ?orderoffset=0 rounds it to
  // the nearest (about twice the source data, finer roads and names half a zoom sooner).
  orderOffset: initialOffset,
  // ?demorderoffset=0 reads elevation one order finer than the default (about 4x the data).
  ...(params.has("demorderoffset") ? { dem: { orderOffset: Number(params.get("demorderoffset")) } } : {}),
  layerMaxOrder: { earth: 9 },
  overview: { layers: ["earth"] },
  workers,
  // ?prefetch=0 turns prefetching off, ?prefetch=<n> builds n tiles at once (for the benchmark).
  ...(params.has("prefetch") ? { prefetch: Number(params.get("prefetch")) === 0 ? (false as const) : { parallel: Number(params.get("prefetch")) } } : {}),
  // The plus bundle keeps landuse at orders 6-10 only: finer zooms read it from order 10, coarser
  // ones from order 6 (large green areas only).
  bundles: {
    // Buildings exist at order 12 only (z13 on); z12 reads them too, all of them by default:
    // MapLibre mixes z12 and z13 tiles in one view (terrain, pitch), and a z12 tile that kept only the
    // large ones left a band without houses that moved as the map was dragged. ?bldarea= keeps only
    // those of at least that many square pixels at z12 (4 is about 1000 m² in Tokyo); ?bldminzoom=13
    // stops drawing them at z12.
    ...(buildings ? { [buildings]: { wholeFeatures: true, minZoom: Number(params.get("bldminzoom") ?? 12), floorMinArea: Number(params.get("bldarea") ?? 0), priority: order ? 2 : 0 } } : {}),
    ...(plus ? { [plus]: { layerMaxOrder: { landuse: 10 }, layerMinOrder: { landuse: 6 }, priority: order ? 1 : 0 } } : {}),
    ...(landcover ? { [landcover]: { priority: order ? 1 : 0 } } : {}),
    ...(dem ? { [dem]: { priority: order ? 3 : 0 } } : {}),
  },
});
// ?trace=1 records every tile request (start, end, aborted, bytes) in window.__trace for the benchmark.
if (params.get("trace") === "1") {
  const trace: { url: string; t0: number; t1?: number; aborted?: boolean; bytes?: number }[] = ((window as unknown as { __trace: typeof trace }).__trace = []);
  addProtocol("equaltiles", async (req, ac) => {
    const e: (typeof trace)[number] = { url: req.url, t0: performance.now() };
    trace.push(e);
    ac.signal.addEventListener("abort", () => { e.aborted = true; e.t1 ??= performance.now(); });
    try {
      const r = await protocol.tile(req, ac);
      e.t1 ??= performance.now();
      e.bytes = (r.data as ArrayBuffer).byteLength;
      return r;
    } catch (err) { e.t1 ??= performance.now(); throw err; }
  });
} else addProtocol("equaltiles", protocol.tile);

// ?labels=0 hides place names (for measuring what labels cost).
const style = params.get("style") ?? equalTilesStyle(`equaltiles://${bundle}`, buildings && `equaltiles://${buildings}`, params.get("underlay") !== "0", plus && `equaltiles://${plus}`, dem && `equaltiles://${dem}`, landcover && `equaltiles://${landcover}`);
// 3D terrain is on unless ?terrain=0 (the terrain button toggles it).
if (dem && params.get("terrain") !== "0" && typeof style !== "string") style.terrain = { source: "dem-terrain", exaggeration: 1 };
if (params.get("labels") === "0" && typeof style !== "string") style.layers = style.layers.filter((l) => l.type !== "symbol");

const map = new MaplibreMap({
  container: "map",
  // ?style=<url> shows another style instead (a Mercator baseline for the benchmark).
  style,
  center: [139.767, 35.681],
  zoom: 10,
  // Mountains read best from the side (a hash with a pitch above maxPitch is ignored whole).
  maxPitch: 85,
  hash: true,
});
mapForCenter = map;

if (typeof style !== "string") {
  document.getElementById("concentration")!.hidden = false;
  const slider = document.getElementById("concentration-shift") as HTMLInputElement;
  const value = document.getElementById("concentration-value") as HTMLOutputElement;
  const sources = ["equaltiles", "plus", "buildings", "earth-low", "landcover"];
  slider.addEventListener("input", () => {
    value.value = slider.valueAsNumber > 0 ? `+${slider.value}` : slider.value;
  });
  // Apply the style and request fresh tiles together when the control is released.
  slider.addEventListener("change", () => {
    const shift = slider.valueAsNumber;
    for (const url of new Set([bundle, plus, buildings, landcover])) {
      if (url) protocol.setOrderOffset(url, shift === 0 ? undefined : (initialOffset ?? -0.5) + shift);
    }
    const next = shiftStyleZoom(style, shift);
    next.layers = next.layers.map((layer, i) => "source" in layer && sources.includes(layer.source) ? layer : style.layers[i]);
    const current = map.getStyle();
    if (current?.projection) next.projection = current.projection;
    next.terrain = map.getTerrain() ?? undefined;
    map.setStyle(next, { diff: false });
  });
}

map.addControl(new NavigationControl({ visualizePitch: true, visualizeRoll: true, showZoom: true, showCompass: true }));
map.addControl(new GlobeControl());
if (dem) map.addControl(new TerrainControl({ source: "dem-terrain", exaggeration: 1 }));
const show = () => { document.getElementById("zoom")!.textContent = `z${map.getZoom().toFixed(1)}`; };
map.on("zoomend", show);
show();
linkTo(document.getElementById("other") as HTMLAnchorElement, map, "healpix.html", true);
(window as unknown as { map: MaplibreMap }).map = map;
