import { Protocol as BaseProtocol, type ProtocolOptions } from "./protocol.js";
import EqualTilesWorker from "./worker.ts?worker&inline";

/** The protocol, building tiles in a bundled Web Worker by default (see ProtocolOptions.workers). */
export class Protocol extends BaseProtocol {
  constructor(options: ProtocolOptions = {}) {
    super({ createWorker: () => new EqualTilesWorker() as never, ...options });
  }
}
export type { ProtocolOptions, RequestParameters } from "./protocol.js";
export { EqualTilesArchive, decodeMlt, decodeMvt, decodeVectorTile, isMlt } from "./archive.js";
export type { ArchiveOptions, EqualTilesIndex, RawTileReader } from "./archive.js";
export { LocalBackend, WorkerBackend, createWorkerHandler } from "./backend.js";
export type { Backend, WorkerLike, WorkerRequest, WorkerResponse } from "./backend.js";
export { chooseOrder, coverBounds } from "./cover.js";
export { tileBounds } from "./mercator.js";
export { encodeMvt } from "./mvt.js";
export { reprojectLayers } from "./reproject.js";
export { healpixCrs, gridToTile, lonLatToPlane, planeToLonLat, FACE_OFFSET, FACE_METRES, GRID_ZOOM_OFFSET } from "./healpix-crs.js";
export { flipLayers } from "./native.js";
export { DemArchive, demOrderFor, parseHpxd, predictChild, heightsOf, inflateRaw, terrariumOf } from "./dem.js";
export type { DemOptions, HpxdTile } from "./dem.js";
export { encodePng } from "./png.js";
export { shiftStyleZoom } from "./shift-style-zoom.js";
export type { StyleZoomShiftOptions } from "./shift-style-zoom.js";
