import { MVT_LINESTRING, MVT_POLYGON, type FlatMvtFeature, type MvtFeature } from "./mvt.js";
import type { Pt } from "./clip.js";

const pointKey = ([x, y]: Pt): string => `${x},${y}`;

function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const entries = map.get(key);
  if (entries) entries.push(value);
  else map.set(key, [value]);
}

function sameAttributes(a: MvtFeature, b: MvtFeature): boolean {
  if (a.unsafeId || b.unsafeId || a.id !== b.id) return false;
  const keys = Object.keys(a.properties);
  return keys.length === Object.keys(b.properties).length
    && keys.every((key) => Object.hasOwn(b.properties, key) && Object.is(a.properties[key], b.properties[key]));
}

type Side = 0 | 1;
type LinePart = {
  feature: number;
  part: number;
  points: Pt[];
  closed: boolean;
  links: [Endpoint?, Endpoint?];
};
type Endpoint = { line: LinePart; side: Side };

function compareParts(a: LinePart, b: LinePart): number {
  return a.feature - b.feature || a.part - b.part;
}

/** Join open paths at unambiguous, exactly matching endpoints. Leave closed paths and cycles as-is. */
export function stitchLineFeatures(features: MvtFeature[]): MvtFeature[] {
  const lines: LinePart[] = [];
  const endpoints = new Map<string, Endpoint[]>();
  features.forEach((feature, fi) => {
    if (feature.type !== MVT_LINESTRING) return;
    feature.geometry.forEach((points, part) => {
      if (points.length < 2) return;
      const first = pointKey(points[0]), last = pointKey(points[points.length - 1]);
      const line: LinePart = { feature: fi, part, points, closed: first === last, links: [] };
      lines.push(line);
      append(endpoints, first, { line, side: 0 });
      append(endpoints, last, { line, side: 1 });
    });
  });

  for (const ends of endpoints.values()) {
    if (ends.length !== 2) continue;
    const [a, b] = ends;
    if (a.line.closed || b.line.closed || !sameAttributes(features[a.line.feature], features[b.line.feature])) continue;
    a.line.links[a.side] = b;
    b.line.links[b.side] = a;
  }

  const consumed = new Map<number, Set<number>>();
  const replacements = new Map<number, { part: number; feature: MvtFeature }[]>();
  for (const start of lines) {
    const [left, right] = start.links;
    if (!!left === !!right) continue; // Only path ends; isolated parts and cycles have no end.
    if (consumed.get(start.feature)?.has(start.part)) continue;
    const points: Pt[] = [];
    let first = start;
    let end: Endpoint | undefined = { line: start, side: left ? 1 : 0 };
    while (end) {
      const line: LinePart = end.line;
      const enter: Side = end.side;
      if (compareParts(line, first) < 0) first = line;
      let removed = consumed.get(line.feature);
      if (!removed) consumed.set(line.feature, removed = new Set());
      removed.add(line.part);
      const ordered = enter === 0 ? line.points : line.points.slice().reverse();
      for (let i = points.length ? 1 : 0; i < ordered.length; i++) points.push(ordered[i]);
      end = line.links[enter === 0 ? 1 : 0];
    }
    append(replacements, first.feature, { part: first.part, feature: { ...features[first.feature], geometry: [points] } });
  }

  if (consumed.size === 0) return features;
  return features.flatMap((feature, fi) => {
    const removed = consumed.get(fi);
    if (!removed) return [feature];
    const entries = replacements.get(fi) ?? [];
    const rest = feature.geometry.filter((_, part) => !removed.has(part));
    if (rest.length) entries.push({ part: feature.geometry.findIndex((_, part) => !removed.has(part)), feature: { ...feature, geometry: rest } });
    return entries.sort((a, b) => a.part - b.part).map((entry) => entry.feature);
  });
}

type RingEdge = { feature: number; from: string; to: string };
type Boundary = { edges: RingEdge[]; area: bigint };
type PointIndex = [Pt[], Pt[]];

function twiceArea(points: Pt[]): bigint {
  let area = 0n;
  for (let i = 0, previous = points[points.length - 1]; i < points.length; i++) {
    const point = points[i];
    area += BigInt(previous[0]) * BigInt(point[1]) - BigInt(previous[1]) * BigInt(point[0]);
    previous = point;
  }
  return area;
}

function pointIndex(points: Iterable<Pt>): PointIndex {
  const x = Array.from(points);
  return [x.sort((a, b) => a[0] - b[0]), x.slice().sort((a, b) => a[1] - b[1])];
}

function lowerBound(points: Pt[], axis: Side, value: number, inclusive: boolean): number {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const middle = lo + Math.floor((hi - lo) / 2);
    const coordinate = points[middle][axis];
    if (coordinate < value || (!inclusive && coordinate === value)) lo = middle + 1;
    else hi = middle;
  }
  return lo;
}

/** Finds T-junctions, including vertices in the middle of a longer unsplit edge. */
function* interiorVertices(a: Pt, b: Pt, points: PointIndex): Generator<Pt> {
  const minX = Math.min(a[0], b[0]), maxX = Math.max(a[0], b[0]);
  const minY = Math.min(a[1], b[1]), maxY = Math.max(a[1], b[1]);
  const x0 = lowerBound(points[0], 0, minX, true), x1 = lowerBound(points[0], 0, maxX, false);
  const y0 = lowerBound(points[1], 1, minY, true), y1 = lowerBound(points[1], 1, maxY, false);
  const dx = BigInt(b[0]) - BigInt(a[0]), dy = BigInt(b[1]) - BigInt(a[1]);
  const byX = x1 - x0 <= y1 - y0;
  const order = points[byX ? 0 : 1];
  for (let i = byX ? x0 : y0, end = byX ? x1 : y1; i < end; i++) {
    const p = order[i];
    if (p === a || p === b || p[0] < minX || p[0] > maxX || p[1] < minY || p[1] > maxY) continue;
    if ((BigInt(p[0]) - BigInt(a[0])) * dy === (BigInt(p[1]) - BigInt(a[1])) * dx) yield p;
  }
}

function orientation(a: Pt, b: Pt, p: Pt): bigint {
  return (BigInt(b[0]) - BigInt(a[0])) * (BigInt(p[1]) - BigInt(a[1]))
    - (BigInt(b[1]) - BigInt(a[1])) * (BigInt(p[0]) - BigInt(a[0]));
}

function between(p: Pt, a: Pt, b: Pt): boolean {
  return (p[0] - a[0]) * (p[0] - b[0]) <= 0 && (p[1] - a[1]) * (p[1] - b[1]) <= 0;
}

/** A cycle with unique vertices can still cross or double back between vertices. */
function isSimpleRing(ring: Pt[]): boolean {
  const edges = ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length];
    return { a, b, minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]),
      minY: Math.min(a[1], b[1]), maxY: Math.max(a[1], b[1]) };
  }).sort((a, b) => a.minX - b.minX);
  for (let i = 0; i < edges.length; i++) {
    const { a, b, maxX, minY, maxY } = edges[i];
    for (let j = i + 1; j < edges.length && edges[j].minX <= maxX; j++) {
      const { a: c, b: d, minY: bottom, maxY: top } = edges[j];
      if (bottom > maxY || top < minY) continue;
      // Neighboring edges can meet at their shared vertex, but cannot overlap.
      const abc = orientation(a, b, c), abd = orientation(a, b, d);
      const cda = orientation(c, d, a), cdb = orientation(c, d, b);
      if ((abc === 0n && c !== a && c !== b && between(c, a, b))
        || (abd === 0n && d !== a && d !== b && between(d, a, b))
        || (cda === 0n && a !== c && a !== d && between(a, c, d))
        || (cdb === 0n && b !== c && b !== d && between(b, c, d))) return false;
      if (abc * abd < 0n && cda * cdb < 0n) return false;
    }
  }
  return true;
}

/** Cancel reversed edges of matching single shells and keep only one exactly area-preserving ring. */
export function stitchPolygonFeatures(features: MvtFeature[]): MvtFeature[] {
  const polygons = new Map<number, Boundary>();
  const vertices = new Map<string, Pt>();
  const occurrences = new Map<string, RingEdge[]>();
  features.forEach((feature, fi) => {
    if (feature.type !== MVT_POLYGON) return;
    for (const points of feature.geometry) {
      if (!points.every((p) => p.every(Number.isSafeInteger))) continue;
      const keys = points.map(pointKey);
      keys.forEach((key, i) => vertices.set(key, points[i]));
      const edges: RingEdge[] = [];
      for (let i = 0; i < keys.length; i++) {
        const from = keys[i], to = keys[(i + 1) % keys.length];
        if (from === to) continue;
        const edge: RingEdge = { feature: fi, from, to };
        edges.push(edge);
        append(occurrences, from < to ? `${from}:${to}` : `${to}:${from}`, edge);
      }
      if (feature.geometry.length === 1 && keys.length >= 3 && new Set(keys).size === keys.length) {
        const area = twiceArea(points);
        if (area > 0n) polygons.set(fi, { edges, area });
      }
    }
  });

  const candidates: [RingEdge, RingEdge][] = [];
  const candidatePoints = new Map<string, Pt>();
  for (const edges of occurrences.values()) {
    if (edges.length !== 2) continue;
    const [a, b] = edges;
    if (a.feature === b.feature || a.from !== b.to || !polygons.has(a.feature) || !polygons.has(b.feature)) continue;
    if (!sameAttributes(features[a.feature], features[b.feature])) continue;
    candidates.push([a, b]);
    candidatePoints.set(a.from, vertices.get(a.from)!);
    candidatePoints.set(a.to, vertices.get(a.to)!);
  }
  if (candidates.length === 0) return features;

  const sortedVertices = pointIndex(vertices.values());
  const sortedCandidates = pointIndex(candidatePoints.values());
  const splitVertices = new Set<Pt>();
  for (const [edge] of occurrences.values()) {
    for (const vertex of interiorVertices(vertices.get(edge.from)!, vertices.get(edge.to)!, sortedCandidates)) {
      splitVertices.add(vertex);
    }
  }

  const cancelled = new Set<RingEdge>();
  const neighbors = new Map<number, number[]>();
  for (const [a, b] of candidates) {
    const from = vertices.get(a.from)!, to = vertices.get(a.to)!;
    if (splitVertices.has(from) || splitVertices.has(to) || !interiorVertices(from, to, sortedVertices).next().done) continue;
    cancelled.add(a);
    cancelled.add(b);
    append(neighbors, a.feature, b.feature);
    append(neighbors, b.feature, a.feature);
  }

  const visited = new Set<number>();
  const replacements = new Map<number, MvtFeature>();
  const absorbed = new Set<number>();
  for (const start of neighbors.keys()) {
    if (visited.has(start)) continue;
    const component = [start];
    visited.add(start);
    for (const feature of component) {
      for (const other of neighbors.get(feature)!) {
        if (visited.has(other)) continue;
        visited.add(other);
        component.push(other);
      }
    }
    const boundary = new Map<string, string>();
    let area = 0n, count = 0, first = start;
    for (const feature of component) {
      first = Math.min(first, feature);
      const polygon = polygons.get(feature)!;
      area += polygon.area;
      for (const edge of polygon.edges) {
        if (cancelled.has(edge)) continue;
        count++;
        boundary.set(edge.from, edge.to);
      }
    }
    if (count < 3 || boundary.size !== count) continue; // Two outgoing edges at one vertex.
    const initial = boundary.keys().next().value!;
    const ring: Pt[] = [];
    let next: string | undefined = initial;
    do {
      ring.push(vertices.get(next)!);
      next = boundary.get(next);
    } while (next !== undefined && next !== initial && ring.length < count);
    if (next !== initial || ring.length !== count || twiceArea(ring) !== area || !isSimpleRing(ring)) continue;
    replacements.set(first, { ...features[first], geometry: [ring] });
    for (const feature of component) if (feature !== first) absorbed.add(feature);
  }
  return absorbed.size === 0 ? features
    : features.flatMap((feature, fi) => absorbed.has(fi) ? [] : [replacements.get(fi) ?? feature]);
}


// Only the opt-in stitching pass needs point objects. Keep the original
// flat parts for unchanged features and flatten only the stitched output.
export function stitchFlatFeatures(features: FlatMvtFeature[]): FlatMvtFeature[] {
  const original = new Map<MvtFeature, FlatMvtFeature>();
  const unpacked = features.map((feature): MvtFeature => {
    const geometry = feature.type === MVT_LINESTRING || feature.type === MVT_POLYGON
      ? feature.geometry.map((part) => Array.from({ length: part.length / 2 }, (_, i): Pt => [part[i * 2], part[i * 2 + 1]]))
      : [];
    const unpackedFeature = { ...feature, geometry };
    original.set(unpackedFeature, feature);
    return unpackedFeature;
  });
  return stitchPolygonFeatures(stitchLineFeatures(unpacked)).map((feature) =>
    original.get(feature) ?? { ...feature, geometry: feature.geometry.map((part) => Int32Array.from(part.flat())) });
}
