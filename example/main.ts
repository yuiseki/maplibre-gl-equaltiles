import { addProtocol, GlobeControl, Map as MaplibreMap, NavigationControl, setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { Protocol } from "../src/index.ts";
import { equalTilesStyle } from "./style.ts";

// maplibre-gl v6 under a bundler needs the worker URL, or it silently draws only the background.
setWorkerUrl(workerUrl);

// The OSM base bundle stores "earth" (land) only down to order 9; finer tiles inherit it from there.
const protocol = new Protocol({ layerMaxOrder: { earth: 9 } });
addProtocol("equaltiles", protocol.tile);

const params = new URLSearchParams(location.search);
const bundle = params.get("bundle") ?? "https://tiles.equaltiles.org/osm-world-base-mlt";

const map = new MaplibreMap({
  container: "map",
  style: equalTilesStyle(`equaltiles://${bundle}`),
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
