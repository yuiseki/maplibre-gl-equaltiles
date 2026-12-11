import type { StyleSpecification } from "maplibre-gl";

export interface StyleZoomShiftOptions {
  /** Shift for screen-size properties, such as line-width and text-size. Defaults to shift. */
  sizeShift?: number;
}

const sizeProperties = new Set([
  "line-width", "line-gap-width", "line-offset", "circle-radius", "circle-stroke-width",
  "text-size", "icon-size", "text-max-width", "symbol-spacing",
]);

function isZoom(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === "zoom";
}

/** Rewrite the stops of zoom expressions in an already cloned style. */
function shiftStops(value: unknown, delta: number): void {
  if (Array.isArray(value)) {
    const op = value[0];
    if (op === "literal") return;
    const step = op === "step" && isZoom(value[1]);
    const interpolate = (op === "interpolate" || op === "interpolate-hcl" || op === "interpolate-lab") && isZoom(value[2]);
    if (step || interpolate) {
      if (step) shiftStops(value[2], delta);
      for (let i = 3; i + 1 < value.length; i += 2) {
        if (typeof value[i] === "number") value[i] += delta;
        shiftStops(value[i + 1], delta);
      }
    } else {
      for (const part of value) shiftStops(part, delta);
    }
  } else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (Array.isArray(object.stops) && object.property === undefined) {
      // Legacy zoom functions have numeric stop keys. Property and composite stops have their own keys.
      for (const stop of object.stops) {
        if (Array.isArray(stop) && typeof stop[0] === "number") {
          stop[0] += delta;
          shiftStops(stop[1], delta);
        }
      }
    } else {
      for (const part of Object.values(object)) shiftStops(part, delta);
    }
  }
}

/**
 * Evaluate a copy of a style's layers at zoom Z + shift. Layer zoom bounds and supported zoom
 * stops move by -shift. Sources and other top-level settings are copied as-is.
 */
export function shiftStyleZoom(
  style: StyleSpecification,
  shift: number,
  { sizeShift = shift }: StyleZoomShiftOptions = {},
): StyleSpecification {
  if (!Number.isFinite(shift) || !Number.isFinite(sizeShift)) throw new RangeError("EqualTiles: style zoom shifts must be finite");
  const result = structuredClone(style);
  if (shift === 0 && sizeShift === 0) return result;
  for (const layer of result.layers) {
    if (shift !== 0) {
      const minimum = layer.minzoom === undefined ? undefined : layer.minzoom - shift;
      const maximum = layer.maxzoom === undefined ? undefined : layer.maxzoom - shift;
      // Keep bounds within the style spec's zoom domain and retain layers for subsequent style diffs.
      if (minimum !== undefined) layer.minzoom = Math.max(0, Math.min(24, minimum));
      if (maximum !== undefined) {
        if (maximum > 24) delete layer.maxzoom;
        else layer.maxzoom = Math.max(0, maximum);
      }
      if ((minimum !== undefined && minimum > 24) || (maximum !== undefined && maximum <= 0)) {
        layer.layout = { ...layer.layout, visibility: "none" };
      }
    }
    if ("filter" in layer) shiftStops(layer.filter, -shift);
    for (const properties of [layer.layout, layer.paint]) {
      if (!properties) continue;
      for (const [key, value] of Object.entries(properties)) {
        shiftStops(value, -(sizeProperties.has(key) ? sizeShift : shift));
      }
    }
  }
  return result;
}
