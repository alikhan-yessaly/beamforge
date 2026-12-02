// Splitting a drawing into parts (pure): a part is an outer closed outline plus everything inside it.
// CAD files often draw an outline as loose LINE / ARC entities, so open paths that meet end to end are chained
// first; a chain that closes counts as an outline.
import { type Polyline, type Vec, distToSegment, pointInPolygon } from "../geom/geom";

const EPS = 1e-6;

function onEdge(p: Vec, poly: Vec[]): boolean {
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) if (distToSegment(p, poly[j]!, poly[i]!) < EPS) return true;
  return false;
}

function area(pts: Vec[]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j]!.x + pts[i]!.x) * (pts[j]!.y - pts[i]!.y);
  return Math.abs(a / 2);
}

interface Unit {
  members: number[];
  /** Outline when the unit is closed (a closed path or a chain that closes), else null. */
  poly: Vec[] | null;
  /** Every point of the unit, for containment of open units. */
  pts: Vec[];
  box: { minX: number; minY: number; maxX: number; maxY: number };
  size: number;
}

function boxOf(pts: Vec[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return { minX, minY, maxX, maxY };
}

/** Closed paths as units of their own; open paths joined into chains by shared end points (within `tol`). */
function units(paths: readonly Polyline[], tol: number): Unit[] {
  const out: Unit[] = [];
  const key = (p: Vec) => `${Math.round(p.x / tol)},${Math.round(p.y / tol)}`;
  const open: number[] = [];
  paths.forEach((p, i) => {
    if (p.closed && p.points.length >= 3) out.push({ members: [i], poly: p.points, pts: p.points, box: boxOf(p.points), size: area(p.points) });
    else if (p.points.length) open.push(i);
  });
  // Union-find over open paths that share an end point.
  const parent = new Map<number, number>(open.map((i) => [i, i]));
  const find = (i: number): number => {
    let r = i;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(i, r);
    return r;
  };
  const ends = new Map<string, { path: number; atStart: boolean }[]>();
  for (const i of open) {
    const pts = paths[i]!.points;
    for (const [p, atStart] of [[pts[0]!, true], [pts[pts.length - 1]!, false]] as const) {
      const k = key(p);
      const list = ends.get(k) ?? [];
      if (list[0]) parent.set(find(i), find(list[0].path));
      list.push({ path: i, atStart });
      ends.set(k, list);
    }
  }
  const groups = new Map<number, number[]>();
  for (const i of open) {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  }
  for (const members of groups.values()) {
    const pts = members.flatMap((i) => paths[i]!.points);
    // Closed when every end point is shared by exactly two path ends: walk the loop to get its outline in order.
    let poly: Vec[] | null = null;
    const memberEnds = members.flatMap((i) => {
      const p = paths[i]!.points;
      return [key(p[0]!), key(p[p.length - 1]!)];
    });
    if (memberEnds.every((k) => ends.get(k)!.length === 2)) {
      const loop: Vec[] = [];
      const used = new Set<number>();
      let cur = members[0]!, fromStart = true;
      while (!used.has(cur)) {
        used.add(cur);
        const p = paths[cur]!.points;
        const seq = fromStart ? p : [...p].reverse();
        loop.push(...seq.slice(0, -1));
        const k = key(seq[seq.length - 1]!);
        const next = ends.get(k)!.find((e) => e.path !== cur || ends.get(k)!.every((x) => x.path === cur));
        if (!next || used.has(next.path)) break;
        cur = next.path;
        fromStart = next.atStart;
      }
      if (used.size === members.length && loop.length >= 3) poly = loop;
    }
    out.push({ members, poly, pts, box: boxOf(pts), size: poly ? area(poly) : 0 });
  }
  return out;
}

/**
 * Groups path indices into parts. A closed outline inside another (at any depth) belongs to the outermost one; an
 * open chain goes to the smallest outer outline that contains all of it, else it is a part of its own. Parts are
 * returned in order of their first path; indices inside a part are sorted.
 */
export function dxfParts(paths: readonly Polyline[], tol = 0.01): number[][] {
  const us = units(paths, tol);
  const inside = (pt: Vec, poly: Vec[]) => pointInPolygon(pt, poly) || onEdge(pt, poly);
  const boxIn = (a: Unit, b: Unit) =>
    a.box.minX >= b.box.minX - EPS && a.box.minY >= b.box.minY - EPS && a.box.maxX <= b.box.maxX + EPS && a.box.maxY <= b.box.maxY + EPS;
  const closed = us.filter((u) => u.poly);
  // Closed unit a inside closed unit b (identical shapes: the one with the lower first index is the outer one).
  const within = (a: Unit, b: Unit): boolean => {
    if (a === b || !boxIn(a, b) || b.size < a.size) return false;
    if (b.size === a.size) return b.members[0]! < a.members[0]! && a.poly!.every((pt) => inside(pt, b.poly!));
    return pointInPolygon(a.poly![0]!, b.poly!) || a.poly!.every((pt) => inside(pt, b.poly!));
  };
  const roots = closed.filter((a) => !closed.some((b) => within(a, b)));
  const owner = new Map<Unit, Unit>();
  for (const a of closed) owner.set(a, roots.includes(a) ? a : (roots.find((r) => within(a, r)) ?? a));
  for (const a of us) {
    if (owner.has(a)) continue;
    const home = roots.filter((r) => boxIn(a, r) && a.pts.every((pt) => inside(pt, r.poly!))).sort((x, y) => x.size - y.size)[0];
    owner.set(a, home ?? a);
  }
  const parts = new Map<Unit, number[]>();
  for (const a of us) {
    const o = owner.get(a)!;
    parts.set(o, [...(parts.get(o) ?? []), ...a.members]);
  }
  return [...parts.values()].map((v) => v.sort((a, b) => a - b)).sort((a, b) => a[0]! - b[0]!);
}
