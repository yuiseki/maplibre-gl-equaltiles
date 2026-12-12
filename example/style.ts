import type { FillExtrusionLayerSpecification, HillshadeLayerSpecification, StyleSpecification } from "maplibre-gl";

/**
 * A plain style for the EqualTiles OSM base bundle (layers earth, landuse, water, roads, places),
 * with buildings from an EqualTiles building bundle (layer buildings, height and min_height in metres)
 * when `buildingsUrl` is given, and hill shading from an EqualTiles elevation bundle when `demUrl` is
 * given (its source "dem-terrain" can carry 3D terrain).
 */
export function equalTilesStyle(sourceUrl: string, buildingsUrl?: string, underlay = true, plusUrl?: string, demUrl?: string, landcoverUrl?: string): StyleSpecification {
  const road = (id: string, filter: unknown[], color: string, width: [number, number, number, number]) => ({
    id,
    type: "line" as const,
    source: "equaltiles",
    "source-layer": "roads",
    filter: filter as never,
    layout: { "line-cap": "round" as const, "line-join": "round" as const },
    paint: { "line-color": color, "line-width": ["interpolate", ["exponential", 1.6], ["zoom"], width[0], width[1], width[2], width[3]] as never },
  });
  return {
    version: 8,
    projection: { type: "globe" },
    // A sky for tilted views over 3D terrain.
    ...(demUrl ? { sky: { "sky-color": "#8fb8de", "horizon-color": "#e4edf3", "fog-color": "#e4edf3", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.9, "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 10, 1, 12, 0] as never } } : {}),
    glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
    sources: {
      equaltiles: { type: "vector", url: sourceUrl },
      // Green areas (landuse: park, grass, forest, ...) and place names, which the base bundle lacks.
      ...(plusUrl ? { plus: { type: "vector" as const, url: plusUrl } } : {}),
      // Low-zoom global landcover (Norder 0-5) so green areas stay visible below z6.
      ...(landcoverUrl ? { landcover: { type: "vector" as const, url: landcoverUrl } } : {}),
      // Land from the coarse tiles only (maxzoom 6), always loaded and stretched under the detailed
      // map, so a zoom-out never shows bare ocean while the detailed tiles are on their way.
      // Elevation as Terrarium tiles: one source for hill shading, one for 3D terrain (the plugin
      // builds each tile once for both).
      ...(demUrl ? {
        dem: { type: "raster-dem" as const, url: demUrl, tileSize: 512, encoding: "terrarium" as const },
        "dem-terrain": { type: "raster-dem" as const, url: demUrl, tileSize: 512, encoding: "terrarium" as const },
      } : {}),
      ...(underlay ? { "earth-low": { type: "vector" as const, tiles: [`${sourceUrl}/{z}/{x}/{y}`], minzoom: 0, maxzoom: 6 } } : {}), ...(buildingsUrl ? { buildings: { type: "vector" as const, url: buildingsUrl } } : {}) },
    layers: [
      { id: "ocean", type: "background", paint: { "background-color": "#a9cbe0" } },
      ...(underlay ? [{ id: "earth-low", type: "fill" as const, source: "earth-low", "source-layer": "earth", maxzoom: 11, paint: { "fill-color": "#f2efe6" } }] : []),
      { id: "earth", type: "fill", source: "equaltiles", "source-layer": "earth", paint: { "fill-color": "#f2efe6" } },
      ...(landcoverUrl ? [{
        id: "landcover",
        type: "fill" as const,
        source: "landcover",
        "source-layer": "landuse",
        maxzoom: 6,
        paint: {
          "fill-color": ["match", ["get", "kind"], ["forest", "wood"], "#d6e6c8", ["park", "grass", "garden"], "#dcebcd", "farmland", "#e8ebd5", "glacier", "#f5f8fa", "sand", "#ede6d6", "#ebe7dc"] as never,
          "fill-opacity": 0.8,
        },
      }] : []),
      { id: "landuse", type: "fill", source: plusUrl ? "plus" : "equaltiles", "source-layer": "landuse", paint: { "fill-color": ["match", ["get", "kind"], ["forest", "wood"], "#d6e6c8", ["park", "grass", "garden"], "#dcebcd", "#ebe7dc"], "fill-opacity": 0.8 } },
      ...(demUrl ? [<HillshadeLayerSpecification>{
        id: "hillshade",
        type: "hillshade",
        source: "dem",
        paint: { "hillshade-shadow-color": "#5a5a6e", "hillshade-highlight-color": "#ffffff", "hillshade-accent-color": "#6e6a5a", "hillshade-exaggeration": 0.5 },
      }] : []),
      { id: "water", type: "fill", source: "equaltiles", "source-layer": "water", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#a9cbe0" } },
      { id: "waterway", type: "line", source: "equaltiles", "source-layer": "water", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#a9cbe0", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.5, 14, 3] } },
      road("path", ["==", ["get", "kind"], "path"], "#c9b9a6", [14, 0.5, 18, 3]),
      road("minor", ["==", ["get", "kind"], "minor_road"], "#ffffff", [11, 0.5, 18, 12]),
      road("major", ["==", ["get", "kind"], "major_road"], "#fde8a8", [8, 0.5, 18, 16]),
      road("highway", ["==", ["get", "kind"], "highway"], "#f6b26b", [5, 0.5, 18, 20]),
      { ...road("rail", ["==", ["get", "kind"], "rail"], "#9a9a9a", [10, 0.5, 18, 3]), paint: { "line-color": "#9a9a9a", "line-width": 1, "line-dasharray": [3, 2] } },
      ...(buildingsUrl ? [<FillExtrusionLayerSpecification>{
        id: "buildings",
        type: "fill-extrusion",
        source: "buildings",
        "source-layer": "buildings",
        paint: {
          "fill-extrusion-color": "#d9d0c4",
          // Most machine-extracted footprints have no height: draw them as low blocks.
          "fill-extrusion-height": ["coalesce", ["get", "height"], 6],
          "fill-extrusion-base": ["coalesce", ["get", "min_height"], 0],
          "fill-extrusion-opacity": 0.85,
        },
      }] : []),
      {
        id: "places",
        type: "symbol",
        source: plusUrl ? "plus" : "equaltiles",
        "source-layer": "places",
        layout: { "text-field": ["get", "name"], "text-font": ["Open Sans Semibold"], "text-size": 12 },
        paint: { "text-color": "#333", "text-halo-color": "#fff", "text-halo-width": 1.5 },
      },
    ],
  };
}

/** Building bundle from ?buildings=: osm (MVT, the default), overture (MLT, on Hugging Face), a URL, or none. */
export function buildingsBundle(params: URLSearchParams): string | undefined {
  const named: Record<string, string> = {
    osm: "https://tiles.equaltiles.org/osm-world-buildings",
    overture: "https://huggingface.co/datasets/KenjiYoshida/equaltiles-overture-buildings/resolve/main/world",
  };
  const b = params.get("buildings") ?? "osm";
  return b === "none" ? undefined : named[b] ?? b;
}

/** Green areas and place names bundle from ?plus=: the OSM plus bundle (default), a URL, or none. */
export function plusBundle(params: URLSearchParams): string | undefined {
  const p = params.get("plus") ?? "https://tiles.equaltiles.org/osm-world-plus";
  return p === "none" ? undefined : p;
}

/** Elevation bundle from ?dem=: the world DEM (default), a URL, or none. */
export function demBundle(params: URLSearchParams): string | undefined {
  const d = params.get("dem") ?? "https://tiles.equaltiles.org/dem-world";
  return d === "none" ? undefined : d;
}

/** Low-zoom global landcover bundle (Norder 0-5) from ?landcover=: Daylight Landcover (default), a URL, or none. */
export function landcoverBundle(params: URLSearchParams): string | undefined {
  const l = params.get("landcover") ?? "https://z.yuiseki.net/static/equaltiles/yuiseki/daylight-landcover";
  return l === "none" ? undefined : l;
}
