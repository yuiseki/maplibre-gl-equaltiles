/** maplibregl.addProtocol handler: equaltiles://<bundle url>[/{z}/{x}/{y}] */
import { resolveOverview, type ArchiveOptions, type EqualTilesArchive } from "./archive.js";
import { LocalBackend, WorkerBackend, type Backend, type WorkerLike } from "./backend.js";
import { GRID_ZOOM_OFFSET } from "./healpix-crs.js";

export interface RequestParameters {
  url: string;
}

export interface ProtocolOptions extends Omit<ArchiveOptions, "readTile" | "index"> {
  /** Protocol name in URLs. Default "equaltiles". */
  scheme?: string;
  /**
   * Web Workers that build the tiles. 0 builds them in this thread. Default: 1 where workers exist
   * and a worker factory is available, else 0.
   */
  workers?: number;
  /** Makes one worker. The package entry point supplies a bundled one. */
  createWorker?: () => WorkerLike;
}

const ZXY = /^(.*)\/(\d+)\/(\d+)\/(\d+)(?:\.[a-z]+)?$/;
const trim = (u: string) => u.replace(/\/+$/, "");

/**
 * Register with `maplibregl.addProtocol("equaltiles", protocol.tile)`.
 *
 * - `equaltiles://https://host/bundle` returns TileJSON built from the bundle's index.json.
 * - `equaltiles://https://host/bundle/{z}/{x}/{y}` returns one Web Mercator vector tile (MVT).
 */
export class Protocol {
  readonly scheme: string;
  readonly backend: Backend;
  private local?: LocalBackend;
  private readonly archiveOptions: Omit<ArchiveOptions, "readTile" | "index">;

  constructor(options: ProtocolOptions = {}) {
    const { scheme, workers, createWorker, ...archive } = options;
    this.scheme = scheme ?? "equaltiles";
    this.archiveOptions = archive;
    const n = workers ?? (createWorker && typeof Worker !== "undefined" ? 1 : 0);
    if (n > 0) {
      if (!createWorker) throw new Error("EqualTiles: workers > 0 needs createWorker");
      this.backend = new WorkerBackend(createWorker, n, archive);
    } else {
      this.local = new LocalBackend(archive);
      this.backend = this.local;
    }
  }

  /** The options that apply to one bundle (its `bundles` entry over the general ones). */
  optionsFor(base: string): Omit<ArchiveOptions, "readTile" | "index"> {
    return { ...this.archiveOptions, ...(this.archiveOptions.bundles?.[base] ?? {}) };
  }

  /** Adds an archive made elsewhere (for example with a custom tile reader). Only without workers. */
  add(archive: EqualTilesArchive): void {
    if (!this.local) throw new Error("EqualTiles: add() works only with workers: 0");
    this.local.add(archive);
  }

  tile = async (params: RequestParameters, abortController?: AbortController): Promise<{ data: ArrayBuffer | Record<string, unknown> }> => {
    const prefix = `${this.scheme}://`;
    if (!params.url.startsWith(prefix)) throw new Error(`EqualTiles: not a ${prefix} URL: ${params.url}`);
    const rest = params.url.slice(prefix.length);
    const m = ZXY.exec(rest);
    if (m) {
      const [, base, z, x, y] = m;
      return { data: await this.backend.tile(trim(base), +z, +x, +y, abortController?.signal) };
    }
    return { data: await this.tileJson(rest) };
  };

  /**
   * Register with `maplibregl.addProtocol("equaltiles-healpix", protocol.healpix)` for a map whose
   * projection is the HEALPix CRS (`addProjection(healpixCrs())`). Tiles are the EqualTiles tiles
   * themselves, not reprojected.
   */
  healpix = async (params: RequestParameters, abortController?: AbortController): Promise<{ data: ArrayBuffer | Record<string, unknown> }> => {
    const prefix = `${this.scheme}-healpix://`;
    if (!params.url.startsWith(prefix)) throw new Error(`EqualTiles: not a ${prefix} URL: ${params.url}`);
    const rest = params.url.slice(prefix.length);
    const m = ZXY.exec(rest);
    if (m) {
      const [, base, z, x, y] = m;
      return { data: await this.backend.healpixTile(trim(base), +z, +x, +y, abortController?.signal) };
    }
    const base = trim(rest);
    const idx = await this.backend.index(base);
    return {
      data: {
        tilejson: "3.0.0",
        tiles: [`${prefix}${base}/{z}/{x}/{y}`],
        // With overviews the grid goes down to its z0 tile (8 x 8 faces).
        minzoom: minZoomOf(resolveOverview(this.optionsFor(base).overview, idx.minOrder), idx.minOrder + GRID_ZOOM_OFFSET),
        maxzoom: idx.maxOrder + GRID_ZOOM_OFFSET,
        attribution: idx.attribution,
        vector_layers: (idx.layers ?? []).map((id) => ({ id, fields: {} })),
      },
    };
  };

  /** TileJSON for a bundle. Zoom range: the HEALPix orders mapped to Mercator zooms. */
  async tileJson(baseUrl: string): Promise<Record<string, unknown>> {
    const base = trim(baseUrl);
    const idx = await this.backend.index(base);
    return {
      tilejson: "3.0.0",
      tiles: [`${this.scheme}://${base}/{z}/{x}/{y}`],
      minzoom: minZoomOf(resolveOverview(this.optionsFor(base).overview, idx.minOrder), idx.minOrder + 1),
      maxzoom: idx.maxOrder + 3,
      attribution: idx.attribution,
      vector_layers: (idx.layers ?? []).map((id) => ({ id, fields: {} })),
    };
  }
}

/** TileJSON minzoom: the overview's, or else the first zoom the bundle draws by itself. */
function minZoomOf(overview: ReturnType<typeof resolveOverview>, own: number): number {
  return overview ? Math.min(own, overview.minZoom) : own;
}
