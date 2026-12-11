import { describe, expect, it } from "vitest";
import type { LineLayerSpecification, StyleSpecification } from "maplibre-gl";
import { shiftStyleZoom } from "../src/shift-style-zoom.js";

const line = (): LineLayerSpecification => ({
  id: "roads",
  type: "line",
  source: "tiles",
  "source-layer": "roads",
  minzoom: 15,
  maxzoom: 20,
  paint: {
    "line-width": ["interpolate", ["linear"], ["zoom"], 15, 1, 18, 4],
    "line-opacity": ["step", ["zoom"], 0.2, 17, 0.8],
  },
});
const style = (layer = line()): StyleSpecification => ({
  version: 8,
  sources: { tiles: { type: "vector", tiles: ["https://example.test/{z}/{x}/{y}"], minzoom: 11, maxzoom: 17 } },
  layers: [layer],
});

describe("shiftStyleZoom", () => {
  it("moves layer limits and interpolate/step stops by the opposite of a fractional shift", () => {
    const original = style();
    const result = shiftStyleZoom(original, -0.75);
    expect(result.layers[0]).toMatchObject({
      minzoom: 15.75,
      maxzoom: 20.75,
      paint: {
        "line-width": ["interpolate", ["linear"], ["zoom"], 15.75, 1, 18.75, 4],
        "line-opacity": ["step", ["zoom"], 0.2, 17.75, 0.8],
      },
    });
    expect(original).toEqual(style());
    expect(result.sources).toEqual(original.sources);
    expect(result.sources).not.toBe(original.sources);
  });

  it("uses sizeShift only for display sizes and moves filter stops with the data shift", () => {
    const roads = line();
    roads.filter = [">", ["get", "kind"], ["step", ["zoom"], 1, 16, 2]];
    const original = style(roads);
    expect(shiftStyleZoom(original, 0.5, { sizeShift: -1 }).layers[0]).toMatchObject({
      minzoom: 14.5,
      filter: [">", ["get", "kind"], ["step", ["zoom"], 1, 15.5, 2]],
      paint: {
        "line-width": ["interpolate", ["linear"], ["zoom"], 16, 1, 19, 4],
        "line-opacity": ["step", ["zoom"], 0.2, 16.5, 0.8],
      },
    });
  });

  it("moves legacy camera stops and leaves literal data and property stops intact", () => {
    const original: StyleSpecification = {
      version: 8,
      sources: style().sources,
      layers: [{
        id: "places", type: "symbol", source: "tiles", "source-layer": "places",
        layout: {
          // Older JSON styles can still use camera functions.
          "text-size": { stops: [[10, 10], [20, 20]] } as unknown as number,
          "text-field": ["coalesce", ["get", "name"], "Unnamed"],
          "text-font": ["literal", ["Open Sans Regular"]],
        },
        paint: { "text-color": { type: "categorical", property: "kind", stops: [[1, "#ffffff"], [2, "#888888"]] } },
      }],
    };
    expect(shiftStyleZoom(original, 1).layers[0]).toMatchObject({
      layout: { "text-size": { stops: [[9, 10], [19, 20]] }, "text-font": ["literal", ["Open Sans Regular"]] },
      paint: { "text-color": { stops: [[1, "#ffffff"], [2, "#888888"]] } },
    });
  });

  it("keeps bounds within the style spec range and hides a layer shifted outside it", () => {
    const roads = { ...line(), minzoom: 0, maxzoom: 1 };
    expect(shiftStyleZoom(style(roads), 2).layers[0]).toMatchObject({
      minzoom: 0, maxzoom: 0, layout: { visibility: "none" },
    });
    const full = { ...line(), minzoom: 0, maxzoom: 24 };
    const shifted = shiftStyleZoom(style(full), -1).layers[0];
    expect(shifted.minzoom).toBe(1);
    expect(shifted.maxzoom).toBeUndefined();
  });

  it("copies the default style without changes and rejects non-finite offsets", () => {
    const original = style();
    expect(shiftStyleZoom(original, 0)).toEqual(original);
    expect(shiftStyleZoom(original, 0)).not.toBe(original);
    expect(() => shiftStyleZoom(original, Infinity)).toThrow(RangeError);
    expect(() => shiftStyleZoom(original, 0, { sizeShift: NaN })).toThrow(RangeError);
  });
});
