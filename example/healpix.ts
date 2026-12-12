// EqualTiles drawn in their own projection: the map's CRS is the HEALPix plane, tiles are used as they are.
import { addProjection, addProtocol, Map as MaplibreMap, setWorkerUrl, TerrainControl, type StyleSpecification } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { healpixCrs, Protocol } from "../src/index.ts";
import { buildingsBundle, demBundle, equalTilesStyle, landcoverBundle, plusBundle } from "./style.ts";
import { TrueNorthNavigationControl } from "./compass.ts";
import { HEALPIX_BEARING, healpixNorth, linkTo } from "./switch.ts";

setWorkerUrl(workerUrl);
addProjection(healpixCrs("custom:healpix"));
const params = new URLSearchParams(location.search);
const bundle = params.get("bundle") ?? "https://tiles.equaltiles.org/osm-world-base-mlt";
const buildings = buildingsBundle(params);
const plus = plusBundle(params);
const landcover = landcoverBundle(params);
const dem = demBundle(params);
// As in the Mercator example: bundles load in turn (base map, green areas and names, buildings,
// elevation; ?order=0 loads them all at once), tiles nearest the screen centre first, ?parallel= at
// a time per bundle (default 8), tiles built in a worker (?workers=0: on the main thread).
const order = params.get("order") !== "0";
let mapForCenter: MaplibreMap | undefined;
const protocol = new Protocol({
  center: () => (mapForCenter ? mapForCenter.getCenter().toArray() as [number, number] : [0, 0]),
  ...(params.has("parallel") ? { parallelTiles: Number(params.get("parallel")) } : {}),
  ...(params.has("workers") ? { workers: Number(params.get("workers")) } : {}),
  overview: { layers: ["earth"] },
  bundles: {
    // Buildings exist at order 12 only (grid z15); grid z13 and z14 merge the order-12 tiles under
    // them, as the Mercator example does from z12 (grid z13 is about Mercator z12.3 in Tokyo).
    // ?bldminzoom= sets the first grid zoom, ?bldarea= drops buildings under that many square pixels.
    ...(buildings ? { [buildings]: { wholeFeatures: true, minZoom: Number(params.get("bldminzoom") ?? 13), floorMinArea: Number(params.get("bldarea") ?? 0), priority: order ? 2 : 0 } } : {}),
    ...(plus ? { [plus]: { layerMaxOrder: { landuse: 10 }, priority: order ? 1 : 0 } } : {}),
    ...(landcover ? { [landcover]: { priority: order ? 1 : 0 } } : {}),
    ...(dem ? { [dem]: { priority: order ? 3 : 0 } } : {}),
  },
});
addProtocol("equaltiles-healpix", protocol.healpix);

// Same layers as the Mercator example. "earth" stops at order 9 (grid zoom 12) in the OSM bundle,
// so it gets its own source with maxzoom 12 and MapLibre overzooms it.
const style: StyleSpecification = equalTilesStyle(`equaltiles-healpix://${bundle}`, buildings && `equaltiles-healpix://${buildings}`, false, plus && `equaltiles-healpix://${plus}`, dem && `equaltiles-healpix://${dem}`, landcover && `equaltiles-healpix://${landcover}`);
// 3D terrain is on unless ?terrain=0 (the terrain button toggles it).
if (dem && params.get("terrain") !== "0") style.terrain = { source: "dem-terrain", exaggeration: 1 };
style.projection = { type: "custom:healpix" } as never;
style.sources.earth = { type: "vector", tiles: [`equaltiles-healpix://${bundle}/{z}/{x}/{y}`], minzoom: 0, maxzoom: 12 };
for (const l of style.layers) if (l.id === "earth") (l as { source: string }).source = "earth";
// The plus bundle keeps landuse at orders 6-10 only (grid zoom 13): the same trick.
if (plus) {
  style.sources["plus-landuse"] = { type: "vector", tiles: [`equaltiles-healpix://${plus}/{z}/{x}/{y}`], minzoom: 0, maxzoom: 13 };
  for (const l of style.layers) if (l.id === "landuse") (l as { source: string }).source = "plus-landuse";
}
// Low-zoom landcover covers Norder 0-5 (grid zoom 0-8); plus takes over at Norder 6 (grid zoom 9).
if (landcover) {
  for (const l of style.layers) if (l.id === "landcover") (l as { maxzoom?: number }).maxzoom = 9;
}
// Outside the 12 faces the plane is not the Earth: paint the ocean from the "healpix" face layer instead.
const ocean = style.layers.findIndex((l) => l.id === "ocean");
style.layers.splice(ocean, 1,
  { id: "outside", type: "background", paint: { "background-color": "#ffffff" } },
  { id: "ocean", type: "fill", source: "earth", "source-layer": "healpix", paint: { "fill-color": "#a9cbe0" } });

// Face coordinates run north-east (x) and north-west (y), so north is 45 degrees to the right of "up" in
// the plane. A bearing of 45 turns the view so north is up.
const map = new MaplibreMap({ container: "map", style, center: [139.767, 35.681], zoom: 10, bearing: HEALPIX_BEARING, maxPitch: 85, hash: true });
mapForCenter = map;
// The needle and its button follow true north, which is not "up" in the plane.
map.addControl(new TrueNorthNavigationControl({ visualizePitch: true, visualizeRoll: true, showZoom: true, showCompass: true }, healpixNorth));
if (dem) map.addControl(new TerrainControl({ source: "dem-terrain", exaggeration: 1 }));
// The zoom and the HEALPix order of the tiles drawn at it (grid zoom = order + 3).
const show = () => { const z = map.getZoom(); document.getElementById("zoom")!.textContent = `z${z.toFixed(1)} · Norder ${Math.max(0, Math.floor(z) - 3)}`; };
map.on("zoomend", show);
show();
linkTo(document.getElementById("other") as HTMLAnchorElement, map, "./", false);
(window as unknown as { map: MaplibreMap }).map = map;
// The protocol too, to ask it for tiles from the console.
(window as unknown as { protocol: Protocol }).protocol = protocol;
