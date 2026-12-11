/** EqualTiles tiles as they are, for a map in the HEALPix CRS: only the y axis is turned over. */
import { MVT_LINESTRING, MVT_POINT, MVT_POLYGON, encodeMvt, type MvtFeature, type MvtLayer, type PropValue } from "./mvt.js";
import type { SourceLayer } from "./projected.js";

function cleanProps(props: Record<string, unknown>): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const k in props) {
    const v = props[k];
    if (typeof v === "string" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "number") { if (Number.isFinite(v)) out[k] = v; }
    else if (typeof v === "bigint") out[k] = Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
    else if (v !== null && v !== undefined) out[k] = JSON.stringify(v);
  }
  return out;
}

/**
 * EqualTiles tile coordinates have y pointing up (SPEC.md section 5); MVT has y pointing down.
 * y' = extent - y puts every vertex where MapLibre expects it. Rings keep their order on the
 * ground (outer counter-clockwise), and MVT wants outer rings with positive area in y-down
 * coordinates, that is clockwise on the ground, so rings are reversed.
 */
export function flipLayers(layers: SourceLayer[]): MvtLayer[] {
  return layers.map((layer) => {
    const E = layer.extent;
    const features: MvtFeature[] = [];
    for (const f of layer.features) {
      const type = f.type === 0 || f.type === 3 ? MVT_POINT : f.type === 1 || f.type === 4 ? MVT_LINESTRING : f.type === 2 || f.type === 5 ? MVT_POLYGON : 0;
      if (!type) continue;
      const geometry = f.parts.map((part) => {
        const pts = part.map((v) => [v.x, E - v.y] as [number, number]);
        if (type === MVT_POLYGON) {
          const a = pts[0], b = pts[pts.length - 1];
          if (pts.length > 1 && a[0] === b[0] && a[1] === b[1]) pts.pop();
          pts.reverse();
        }
        return pts;
      }).filter((p) => p.length > (type === MVT_POLYGON ? 2 : type === MVT_LINESTRING ? 1 : 0));
      if (!geometry.length) continue;
      const id = typeof f.id === "bigint" ? (Number.isSafeInteger(Number(f.id)) ? Number(f.id) : undefined) : f.id;
      features.push({ id, type: type as 1 | 2 | 3, geometry: type === MVT_POINT ? geometry.flat().map((p) => [p]) : geometry, properties: cleanProps(f.properties) });
    }
    return { name: layer.name, extent: E, features };
  });
}

export function flipToMvt(layers: SourceLayer[]): Uint8Array {
  return encodeMvt(flipLayers(layers));
}
