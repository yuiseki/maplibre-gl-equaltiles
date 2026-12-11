import { addProtocol, GlobeControl, Map as MaplibreMap, NavigationControl, prewarm, setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { Protocol } from "../src/index.ts";
import { buildingsBundle, equalTilesStyle } from "./style.ts";

// maplibre-gl v6 under a bundler needs the worker URL, or it silently draws only the background.
setWorkerUrl(workerUrl);
// ?prewarm=1 starts MapLibre's own worker pool before the map is made (for the benchmark).
if (new URLSearchParams(location.search).get("prewarm") === "1") prewarm();

// The OSM base bundle stores "earth" (land) only down to order 9; finer tiles inherit it from there.
const params = new URLSearchParams(location.search);
// ?workers=0 builds tiles on the main thread (for comparison).
const workers = params.has("workers") ? Number(params.get("workers")) : undefined;
const bundle = params.get("bundle") ?? "https://tiles.equaltiles.org/osm-world-base-mlt";
const buildings = buildingsBundle(params);

// Below z6 the base bundle has no tiles of its own size: build those zooms from order 4, land only.
// Each building is stored whole in the tile holding its centroid, so building tiles read their neighbours.
const protocol = new Protocol({
  layerMaxOrder: { earth: 9 },
  overview: { layers: ["earth"] },
  workers,
  ...(buildings ? { bundles: { [buildings]: { wholeFeatures: true } } } : {}),
});
addProtocol("equaltiles", protocol.tile);

const map = new MaplibreMap({
  container: "map",
  // ?style=<url> shows another style instead (a Mercator baseline for the benchmark).
  style: params.get("style") ?? equalTilesStyle(`equaltiles://${bundle}`, buildings && `equaltiles://${buildings}`),
  center: [139.767, 35.681],
  zoom: 10,
  hash: true,
});
map.addControl(new NavigationControl());
map.addControl(new GlobeControl());
const show = () => { document.getElementById("zoom")!.textContent = `z${map.getZoom().toFixed(1)}`; };
map.on("zoomend", show);
show();
(window as unknown as { map: MaplibreMap }).map = map;
