/** Web Mercator tile helpers. */

export interface LonLatBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Latitude limit of Web Mercator. */
export const MAX_MERCATOR_LAT = 85.0511287798066;

const lonOf = (x: number, n: number): number => (x / n) * 360 - 180;
const latOf = (y: number, n: number): number => {
  const t = Math.PI * (1 - (2 * y) / n);
  return (Math.atan(Math.sinh(t)) * 180) / Math.PI;
};

/** Longitude/latitude bounds of Web Mercator tile z/x/y. */
export function tileBounds(z: number, x: number, y: number): LonLatBounds {
  const n = 2 ** z;
  return { west: lonOf(x, n), east: lonOf(x + 1, n), north: latOf(y, n), south: latOf(y + 1, n) };
}

/**
 * Projects lon/lat into the pixel space of tile z/x/y, scaled to `extent`.
 * x grows east, y grows south (MVT convention). Latitude is clamped to the Mercator limit.
 */
export function makeProjector(z: number, x: number, y: number, extent: number) {
  const n = 2 ** z;
  return (lon: number, lat: number, out: [number, number] = [0, 0]): [number, number] => {
    const la = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
    const s = Math.sin((la * Math.PI) / 180);
    const mx = (lon + 180) / 360;
    const my = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    out[0] = (mx * n - x) * extent;
    out[1] = (my * n - y) * extent;
    return out;
  };
}
