import type { StyleSpecification } from "maplibre-gl";

/** A plain style for the EqualTiles OSM base bundle (layers earth, landuse, water, roads, places). */
export function equalTilesStyle(sourceUrl: string): StyleSpecification {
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
    glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
    sources: { equaltiles: { type: "vector", url: sourceUrl } },
    layers: [
      { id: "ocean", type: "background", paint: { "background-color": "#a9cbe0" } },
      { id: "earth", type: "fill", source: "equaltiles", "source-layer": "earth", paint: { "fill-color": "#f2efe6" } },
      { id: "landuse", type: "fill", source: "equaltiles", "source-layer": "landuse", paint: { "fill-color": ["match", ["get", "kind"], ["forest", "wood"], "#d6e6c8", ["park", "grass", "garden"], "#dcebcd", "#ebe7dc"], "fill-opacity": 0.8 } },
      { id: "water", type: "fill", source: "equaltiles", "source-layer": "water", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#a9cbe0" } },
      { id: "waterway", type: "line", source: "equaltiles", "source-layer": "water", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#a9cbe0", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.5, 14, 3] } },
      road("path", ["==", ["get", "kind"], "path"], "#c9b9a6", [14, 0.5, 18, 3]),
      road("minor", ["==", ["get", "kind"], "minor_road"], "#ffffff", [11, 0.5, 18, 12]),
      road("major", ["==", ["get", "kind"], "major_road"], "#fde8a8", [8, 0.5, 18, 16]),
      road("highway", ["==", ["get", "kind"], "highway"], "#f6b26b", [5, 0.5, 18, 20]),
      { ...road("rail", ["==", ["get", "kind"], "rail"], "#9a9a9a", [10, 0.5, 18, 3]), paint: { "line-color": "#9a9a9a", "line-width": 1, "line-dasharray": [3, 2] } },
      {
        id: "places",
        type: "symbol",
        source: "equaltiles",
        "source-layer": "places",
        layout: { "text-field": ["get", "name"], "text-font": ["Open Sans Semibold"], "text-size": 12 },
        paint: { "text-color": "#333", "text-halo-color": "#fff", "text-halo-width": 1.5 },
      },
    ],
  };
}
