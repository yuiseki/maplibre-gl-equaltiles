// Links between the Mercator page and the HEALPix page that keep the view: the same place, the same
// ground scale, the same way up.
import type { Map as MaplibreMap } from "maplibre-gl";
import { FACE_METRES, GRID_ZOOM_OFFSET, lonLatToPlane } from "../src/index.ts";

const EQUATOR = 2 * Math.PI * 6378137;

/**
 * Grid zoom of the HEALPix CRS minus Mercator zoom, for the same metres per pixel at `lat`: a grid
 * tile at zoom z is 2^GRID_ZOOM_OFFSET faces / 2^z wide, a Mercator tile the equator / 2^z times
 * cos(lat). (HEALPix is equal-area, not conformal: the scale is a mean one.)
 */
export function healpixZoomOffset(lat: number): number {
  return Math.log2((2 ** GRID_ZOOM_OFFSET * FACE_METRES) / (EQUATOR * Math.cos((lat * Math.PI) / 180)));
}

/** North is about 45 degrees to the right of "up" in the HEALPix plane, exactly so at face centres. */
export const HEALPIX_BEARING = 45;

/**
 * Where north points in the HEALPix plane at (lng, lat), in degrees clockwise from "up" (+v): the
 * bearing that puts north up there. 45 at the face centres, more or less elsewhere.
 */
export function healpixNorth(lng: number, lat: number): number {
  const e = 1e-4, a = lonLatToPlane(lng, lat - e), b = lonLatToPlane(lng, lat + e);
  return (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;
}

/**
 * The map's bearing measured from true north instead of from "up" in the plane: `planeBearing` minus
 * `north`, where north points in the plane (healpixNorth), in -180..180.
 */
export function trueBearing(planeBearing: number, north: number): number {
  const b = (((planeBearing - north) % 360) + 540) % 360 - 180;
  return b === -180 ? 180 : b;
}

/** Keeps `a`'s href pointing at the other page with this map's view (and the same query). */
export function linkTo(a: HTMLAnchorElement, map: MaplibreMap, page: string, toHealpix: boolean): void {
  const update = () => {
    const c = map.getCenter(), off = healpixZoomOffset(c.lat);
    const zoom = map.getZoom() + (toHealpix ? off : -off);
    const north = healpixNorth(c.lng, c.lat);
    const bearing = map.getBearing() + (toHealpix ? north : -north);
    const b = ((bearing + 540) % 360) - 180;
    const parts = [zoom.toFixed(2), c.lat.toFixed(5), c.lng.toFixed(5), b.toFixed(1).replace(/\.0$/, ""), map.getPitch().toFixed(0)];
    a.href = `${page}${location.search}#${parts.join("/")}`;
  };
  map.on("moveend", update);
  update();
}
