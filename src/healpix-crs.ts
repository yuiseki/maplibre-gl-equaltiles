/**
 * The HEALPix plane as a MapLibre CRS (maplibre-gl >= 6, experimental `addProjection`).
 *
 * In face coordinates (x along HEALPix ix, y along iy, SPEC.md section 3) every base face is an
 * axis-aligned unit square, and the 12 faces sit in a diagonal strip of the plane (u, v):
 *   E_j at (j, -j),  N_j at (j + 1, -j),  S_j at (j, -j - 1),  j = 0..3
 * (from the HEALPix neighbour table: N_j touches E_j on its +x side, S_j on its -y side).
 * An 8 x 8 face square with its top-left corner at (0, 1) holds them all, so EqualTiles tile
 * (face, order k, ix, iy) is grid tile z = k + 3 of one quad tree: MapLibre can draw the
 * EqualTiles archives as they are, in the HEALPix projection, with no reprojection.
 */
import { lonLatToXYF, xyfToLonLat } from "./vendor/healpix.js";

/** Plane position (u, v) of each face's (0, 0) corner, in face widths. */
export const FACE_OFFSET: [number, number][] = [
  [1, 0], [2, -1], [3, -2], [4, -3], // N0..N3
  [0, 0], [1, -1], [2, -2], [3, -3], // E0..E3
  [0, -1], [1, -2], [2, -3], [3, -4], // S0..S3
];

/** Grid zoom of HEALPix order 0: the grid's z0 tile is 8 = 2^3 faces wide. */
export const GRID_ZOOM_OFFSET = 3;
const GRID_FACES = 2 ** GRID_ZOOM_OFFSET;
/** Top-left corner of grid tile 0/0/0, in face widths. */
const ORIGIN_U = 0, ORIGIN_V = 1;

/** Width of a base face in metres: the side of a square of 1/12 of the Earth's area (mean radius). */
export const FACE_METRES = 6371008.8 * Math.sqrt(Math.PI / 3);

const faceAt = new Map(FACE_OFFSET.map(([u, v], f) => [`${u},${v}`, f]));

/** lon/lat (degrees) -> plane (u, v) in face widths. */
export function lonLatToPlane(lon: number, lat: number): [number, number] {
  const f = lonLatToXYF(lon, lat);
  const [u, v] = FACE_OFFSET[f.face];
  return [u + f.x, v + f.y];
}

/** Plane (u, v) -> lon/lat, or null outside the 12 faces. */
export function planeToLonLat(u: number, v: number): [number, number] | null {
  const fu = Math.floor(u), fv = Math.floor(v);
  const face = faceAt.get(`${fu},${fv}`);
  if (face === undefined) return null;
  const ll = xyfToLonLat(face, u - fu, v - fv);
  return [ll[0], ll[1]];
}

/** The EqualTiles tile behind grid tile z/x/y, or null for a grid tile outside the faces. */
export function gridToTile(z: number, x: number, y: number): { face: number; order: number; ix: number; iy: number } | null {
  const order = z - GRID_ZOOM_OFFSET;
  if (order < 0) return null;
  const n = 2 ** order;
  const cu = x + ORIGIN_U * n;            // cell column in the plane, counted from u = 0
  const cv = ORIGIN_V * n - y - 1;        // cell row in the plane, counted upward from v = 0
  const fu = Math.floor(cu / n), fv = Math.floor(cv / n);
  const face = faceAt.get(`${fu},${fv}`);
  if (face === undefined) return null;
  return { face, order, ix: cu - fu * n, iy: cv - fv * n };
}

/** The CRS object for `maplibregl.addProjection`. */
export function healpixCrs(name = "custom:healpix") {
  return {
    name,
    projection: {
      forward([lon, lat]: number[]): number[] {
        const [u, v] = lonLatToPlane(lon, lat);
        return [u * FACE_METRES, v * FACE_METRES];
      },
      inverse([x, y]: number[]): number[] | null {
        return planeToLonLat(x / FACE_METRES, y / FACE_METRES);
      },
    },
    tileMatrixSet: { origin: [ORIGIN_U * FACE_METRES, ORIGIN_V * FACE_METRES] as [number, number], extentAtZoom0: GRID_FACES * FACE_METRES },
  };
}
