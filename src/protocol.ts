/** maplibregl.addProtocol handler: equaltiles://<bundle url>[/{z}/{x}/{y}] */
import { EqualTilesArchive, type ArchiveOptions } from "./archive.js";

export interface RequestParameters {
  url: string;
}

const ZXY = /^(.*)\/(\d+)\/(\d+)\/(\d+)(?:\.[a-z]+)?$/;

/**
 * Register with `maplibregl.addProtocol("equaltiles", protocol.tile)`.
 *
 * - `equaltiles://https://host/bundle` returns TileJSON built from the bundle's index.json.
 * - `equaltiles://https://host/bundle/{z}/{x}/{y}` returns one Web Mercator vector tile (MVT).
 */
export class Protocol {
  private readonly archives = new Map<string, EqualTilesArchive>();
  private readonly options: ArchiveOptions;
  readonly scheme: string;

  constructor(options: ArchiveOptions & { scheme?: string } = {}) {
    const { scheme, ...rest } = options;
    this.scheme = scheme ?? "equaltiles";
    this.options = rest;
  }

  /** The archive for a bundle URL (one per URL, shared by all requests). */
  archive(baseUrl: string): EqualTilesArchive {
    const key = baseUrl.replace(/\/+$/, "");
    let a = this.archives.get(key);
    if (!a) { a = new EqualTilesArchive(key, this.options); this.archives.set(key, a); }
    return a;
  }

  /** Adds an archive made elsewhere (for example with a custom tile reader). */
  add(archive: EqualTilesArchive): void {
    this.archives.set(archive.baseUrl, archive);
  }

  tile = async (params: RequestParameters, abortController?: AbortController): Promise<{ data: ArrayBuffer | Record<string, unknown> }> => {
    const prefix = `${this.scheme}://`;
    if (!params.url.startsWith(prefix)) throw new Error(`EqualTiles: not a ${prefix} URL: ${params.url}`);
    const rest = params.url.slice(prefix.length);
    const m = ZXY.exec(rest);
    if (m) {
      const [, base, z, x, y] = m;
      const data = await this.archive(base).mercatorTile(+z, +x, +y, abortController?.signal);
      return { data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer };
    }
    return { data: await this.tileJson(rest) };
  };

  /** TileJSON for a bundle. Zoom range: the HEALPix orders mapped to Mercator zooms. */
  async tileJson(baseUrl: string): Promise<Record<string, unknown>> {
    const base = baseUrl.replace(/\/+$/, "");
    const idx = await this.archive(base).index();
    return {
      tilejson: "3.0.0",
      tiles: [`${this.scheme}://${base}/{z}/{x}/{y}`],
      minzoom: Math.max(0, idx.minOrder + 2),
      maxzoom: idx.maxOrder + 3,
      attribution: idx.attribution,
      vector_layers: (idx.layers ?? []).map((id) => ({ id, fields: {} })),
    };
  }
}
