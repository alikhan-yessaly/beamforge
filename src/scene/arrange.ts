// Arranging objects on the bed (pure): distribute with a set gap, linear/grid copies, and automatic packing
// (bounding boxes, optional rotation for the tightest box, a minimum gap). Every function returns a new Doc.
import { type Box, type Vec, apply, mul, pointInPolygon, rotate, translate } from "../geom/geom";
import type { Doc, MachineProfile, SceneObject } from "./model";
import { canBeScrap } from "../job/layers";
import { imageFrame, objectBox, pasteObjects, selectionBox } from "./ops";

const width = (b: Box) => b.maxX - b.minX;
const height = (b: Box) => b.maxY - b.minY;
const moved = (o: SceneObject, dx: number, dy: number): SceneObject => (dx || dy ? { ...o, mat: mul(translate(dx, dy), o.mat) } : o);

/**
 * Space the selected objects along x or y so each starts `gap` mm after the previous one ends (in their current
 * order along that axis). The first stays put. A null gap spreads them evenly between the first and the last.
 */
export function distribute(doc: Doc, ids: ReadonlySet<string>, axis: "x" | "y", gap: number | null): Doc {
  const sel = doc.objects.filter((o) => ids.has(o.id));
  if (sel.length < 2 || (gap !== null && !Number.isFinite(gap))) return doc;
  const lo = (b: Box) => (axis === "x" ? b.minX : b.minY);
  const size = (b: Box) => (axis === "x" ? width(b) : height(b));
  const items = sel.map((o) => ({ o, b: objectBox(o) })).sort((a, c) => lo(a.b) - lo(c.b) || size(a.b) - size(c.b));
  let g = gap;
  if (g === null) {
    // Even spacing: the same space between neighbours, with the outer two fixed.
    const first = items[0]!.b, last = items[items.length - 1]!.b;
    const span = (axis === "x" ? last.maxX : last.maxY) - lo(first);
    g = (span - items.reduce((s, it) => s + size(it.b), 0)) / (items.length - 1);
  }
  const target = new Map<string, number>();
  let at = lo(items[0]!.b);
  for (const it of items) {
    target.set(it.o.id, at - lo(it.b));
    at += size(it.b) + g;
  }
  return {
    ...doc,
    objects: doc.objects.map((o) => {
      const d = target.get(o.id);
      return d === undefined ? o : axis === "x" ? moved(o, d, 0) : moved(o, 0, d);
    }),
  };
}

export const MAX_PATTERN_COPIES = 2500;

/**
 * Linear / grid pattern on the bed: `cols` × `rows` copies of the selection as one block, `gapX` / `gapY` mm apart
 * (between the blocks' boxes; negative overlaps them). Returns the doc and the ids of the original and every copy.
 */
export function linearArray(doc: Doc, ids: ReadonlySet<string>, cols: number, rows: number, gapX: number, gapY: number): { doc: Doc; ids: Set<string> } | { error: string } {
  const sel = doc.objects.filter((o) => ids.has(o.id));
  if (!sel.length) return { error: "empty" };
  cols = Math.max(1, Math.round(cols));
  rows = Math.max(1, Math.round(rows));
  if (!Number.isFinite(gapX) || !Number.isFinite(gapY) || cols * rows > MAX_PATTERN_COPIES) return { error: "count" };
  let b = objectBox(sel[0]!);
  for (const o of sel) {
    const ob = objectBox(o);
    b = { minX: Math.min(b.minX, ob.minX), minY: Math.min(b.minY, ob.minY), maxX: Math.max(b.maxX, ob.maxX), maxY: Math.max(b.maxY, ob.maxY) };
  }
  const sx = width(b) + gapX, sy = height(b) + gapY;
  let d = doc;
  const all = new Set(sel.map((o) => o.id));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!r && !c) continue;
      const p = pasteObjects(d, sel, c * sx, r * sy);
      d = p.doc;
      for (const id of p.ids) all.add(id);
    }
  }
  return { doc: d, ids: all };
}

/** World-space outline points of an object (its paths and picture frame), for rotation fitting. */
function worldPoints(o: SceneObject): Vec[] {
  const pts: Vec[] = [];
  const add = (ps: readonly Vec[]) => {
    const step = Math.max(1, Math.floor(ps.length / 400));
    for (let i = 0; i < ps.length; i += step) pts.push(apply(o.mat, ps[i]!));
  };
  for (const p of o.paths) add(p.points);
  if (o.image) add(imageFrame(o.image).points);
  return pts;
}

function rotatedSize(pts: Vec[], rad: number): { w: number; h: number } {
  const c = Math.cos(rad), s = Math.sin(rad);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    const x = p.x * c - p.y * s, y = p.x * s + p.y * c;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { w: maxX - minX, h: maxY - minY };
}

/** The turn (degrees, 0–179) that gives the object the smallest bounding box, preferring the current one on ties. */
export function bestFitAngle(o: SceneObject): number {
  const pts = worldPoints(o);
  if (pts.length < 2) return 0;
  const area = (deg: number) => {
    const r = rotatedSize(pts, (deg * Math.PI) / 180);
    return r.w * r.h;
  };
  let best = 0, bestArea = area(0);
  for (let deg = 1; deg < 180; deg++) {
    const a = area(deg);
    if (a < bestArea * 0.995) [best, bestArea] = [deg, a];
  }
  // Refine to a tenth of a degree around the winner.
  for (let deg = best - 1; deg <= best + 1; deg += 0.1) {
    const a = area(deg);
    if (a < bestArea * 0.9999) [best, bestArea] = [deg, a];
  }
  return Math.round(best * 10) / 10;
}

interface Item { o: SceneObject; w: number; h: number }
interface Placed { o: SceneObject; x: number; y: number; w: number; h: number; turned: boolean }

/** Skyline bottom-left packing of w × h boxes into a W-wide strip of height H; each may turn 90° when allowed. */
function skyline(items: Item[], W: number, H: number, turn: boolean): { placed: Placed[]; left: Item[] } {
  let sky: { x: number; y: number; w: number }[] = [{ x: 0, y: 0, w: W }];
  const placed: Placed[] = [], left: Item[] = [];
  const fitAt = (i: number, w: number): number | null => {
    if (sky[i]!.x + w > W + 1e-9) return null;
    let y = 0, rest = w;
    for (let j = i; rest > 1e-9; j++) {
      const s = sky[j];
      if (!s) return null;
      y = Math.max(y, s.y);
      rest -= s.w;
    }
    return y;
  };
  for (const it of items) {
    let best: { i: number; y: number; w: number; h: number; turned: boolean } | null = null;
    for (const [w, h, turned] of turn && Math.abs(it.w - it.h) > 1e-6 ? ([[it.w, it.h, false], [it.h, it.w, true]] as const) : ([[it.w, it.h, false]] as const)) {
      for (let i = 0; i < sky.length; i++) {
        const y = fitAt(i, w);
        if (y === null || y + h > H + 1e-9) continue;
        if (!best || y + h < best.y + best.h - 1e-9 || (Math.abs(y + h - best.y - best.h) <= 1e-9 && sky[i]!.x < sky[best.i]!.x)) best = { i, y, w, h, turned };
      }
    }
    if (!best) {
      left.push(it);
      continue;
    }
    const x = sky[best.i]!.x;
    placed.push({ o: it.o, x, y: best.y, w: best.w, h: best.h, turned: best.turned });
    // Raise the skyline under the new box.
    const top = best.y + best.h, end = x + best.w;
    const next: typeof sky = [];
    for (const s of sky) {
      const sEnd = s.x + s.w;
      if (sEnd <= x + 1e-9 || s.x >= end - 1e-9) next.push(s);
      else {
        if (s.x < x) next.push({ x: s.x, y: s.y, w: x - s.x });
        if (sEnd > end) next.push({ x: end, y: s.y, w: sEnd - end });
      }
    }
    next.push({ x, y: top, w: best.w });
    next.sort((a, b) => a.x - b.x);
    sky = next.reduce<typeof sky>((acc, s) => {
      const last = acc[acc.length - 1];
      if (last && Math.abs(last.y - s.y) < 1e-9 && Math.abs(last.x + last.w - s.x) < 1e-9) last.w += s.w;
      else acc.push({ ...s });
      return acc;
    }, []);
  }
  return { placed, left };
}

/** Where auto arrange puts the parts: a compact block at the home corner, a compact block where they are, or into scraps. */
export type ArrangePlace = "corner" | "here" | "scraps";

export interface ArrangeOptions {
  /** Minimum space between objects and from the bed (or scrap) edge, mm. */
  gap: number;
  /** Turn each object to its tightest bounding box, and let the packer turn it a further 90°. */
  rotate: boolean;
  /** Default "corner". */
  place?: ArrangePlace;
}

export interface ArrangeResult {
  doc: Doc;
  /** Parts that didn't fit and stayed where they were. */
  left: number;
  /** In "scraps" mode: no scrap was available (none marked, or none selected and none in the document). */
  noScraps?: boolean;
  /** Nothing to place (only scraps selected). */
  noParts?: boolean;
}

interface Layout { placed: Placed[]; left: Item[]; /** Extent of the placed boxes without the trailing gap. */ blockW: number; blockH: number }

/**
 * The most compact block: skyline-pack at a range of strip widths (never placing fewer than the full-width run)
 * and keep the one with the smallest longer side, then the smallest area. Deterministic.
 */
function compactLayout(items: Item[], W: number, H: number, turn: boolean, gap: number): Layout {
  const run = (w: number): Layout => {
    const r = skyline(items, w, H, turn);
    let bw = 0, bh = 0;
    for (const p of r.placed) {
      bw = Math.max(bw, p.x + p.w);
      bh = Math.max(bh, p.y + p.h);
    }
    return { ...r, blockW: Math.max(0, bw - gap), blockH: Math.max(0, bh - gap) };
  };
  const full = run(W);
  if (!items.length || !full.placed.length) return full;
  let best = full;
  const score = (l: Layout) => [Math.max(l.blockW, l.blockH), l.blockW * l.blockH] as const;
  const better = (a: Layout, b: Layout) => {
    const [a1, a2] = score(a), [b1, b2] = score(b);
    return a1 < b1 - 1e-9 || (Math.abs(a1 - b1) <= 1e-9 && a2 < b2 - 1e-9);
  };
  const widest = Math.max(...items.map((i) => (turn ? Math.min(i.w, i.h) : i.w)));
  const lo = Math.min(W, Math.max(widest, Math.sqrt(items.reduce((s, i) => s + i.w * i.h, 0))));
  const STEPS = 30;
  for (let k = 0; k <= STEPS; k++) {
    const r = run(lo + ((W - lo) * k) / STEPS);
    if (r.placed.length >= full.placed.length && better(r, best)) best = r;
  }
  return best;
}

const turnedAbout = (o: SceneObject): SceneObject => {
  const b = objectBox(o), c = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  return { ...o, mat: mul(translate(c.x, c.y), mul(rotate(Math.PI / 2), mul(translate(-c.x, -c.y), o.mat))) };
};

// ---------- Scraps ----------

interface Rect { minX: number; minY: number; maxX: number; maxY: number }
const EPS = 1e-6;

/** The scrap's outline in bed mm: its largest closed path (holes are ignored). */
function scrapOutline(o: SceneObject): Vec[] | null {
  let best: Vec[] | null = null, bestArea = 0;
  for (const p of o.paths) {
    if (!p.closed || p.points.length < 3) continue;
    const pts = p.points.map((v) => apply(o.mat, v));
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const u = pts[i]!, v = pts[(i + 1) % pts.length]!;
      a += u.x * v.y - v.x * u.y;
    }
    a = Math.abs(a) / 2;
    if (a > bestArea) [best, bestArea] = [pts, a];
  }
  return best;
}

const polyArea = (pts: Vec[]): number => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const u = pts[i]!, v = pts[(i + 1) % pts.length]!;
    a += u.x * v.y - v.x * u.y;
  }
  return Math.abs(a) / 2;
};

/** Whether the segment a–b passes through the inside of the rectangle (Liang–Barsky on the open box). */
function segmentHitsRect(a: Vec, b: Vec, r: Rect): boolean {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x - r.minX], [dx, r.maxX - a.x], [-dy, a.y - r.minY], [dy, r.maxY - a.y]] as const) {
    if (Math.abs(p) < 1e-12) {
      if (q <= 0) return false;
    } else {
      const k = q / p;
      if (p < 0) {
        if (k > t1) return false;
        t0 = Math.max(t0, k);
      } else {
        if (k < t0) return false;
        t1 = Math.min(t1, k);
      }
    }
  }
  return t1 - t0 > 1e-9;
}

/** The rectangle lies inside the polygon: all corners inside and no outline edge cuts through it. */
function rectInPolygon(r: Rect, poly: Vec[]): boolean {
  const s = { minX: r.minX + EPS, minY: r.minY + EPS, maxX: r.maxX - EPS, maxY: r.maxY - EPS };
  if (s.maxX <= s.minX || s.maxY <= s.minY) return false;
  for (const c of [{ x: s.minX, y: s.minY }, { x: s.maxX, y: s.minY }, { x: s.maxX, y: s.maxY }, { x: s.minX, y: s.maxY }]) if (!pointInPolygon(c, poly)) return false;
  for (let i = 0; i < poly.length; i++) if (segmentHitsRect(poly[i]!, poly[(i + 1) % poly.length]!, s)) return false;
  return true;
}

const rectsOverlap = (a: Rect, b: Rect) => a.minX < b.maxX - EPS && b.minX < a.maxX - EPS && a.minY < b.maxY - EPS && b.minY < a.maxY - EPS;

/**
 * Place parts into scraps (everything in a frame where the home corner is the top-left, so "bottom-left fill" runs
 * from the scrap's corner nearest home). `boxes` are the parts' sizes; returns for each part the scrap-frame top-left
 * corner of its box and whether it was turned, or null when it fits nowhere.
 */
function fillScraps(
  parts: { w: number; h: number }[],
  scraps: Vec[][],
  obstacles: Rect[],
  gap: number,
  turn: boolean,
  bed: { w: number; h: number },
): ({ x: number; y: number; turned: boolean } | null)[] {
  const out: ({ x: number; y: number; turned: boolean } | null)[] = parts.map(() => null);
  const order = parts.map((_, i) => i).sort((a, b) => parts[b]!.w * parts[b]!.h - parts[a]!.w * parts[a]!.h || Math.max(parts[b]!.w, parts[b]!.h) - Math.max(parts[a]!.w, parts[a]!.h));
  const scrapOrder = scraps.map((_, i) => i).sort((a, b) => polyArea(scraps[b]!) - polyArea(scraps[a]!));
  const placed: Rect[] = [];
  for (const pi of order) {
    const part = parts[pi]!;
    const orients = turn && Math.abs(part.w - part.h) > EPS ? ([[part.w, part.h, false], [part.h, part.w, true]] as const) : ([[part.w, part.h, false]] as const);
    for (const si of scrapOrder) {
      const poly = scraps[si]!;
      // Only what lies over this scrap matters: candidates and blockers outside its box are skipped.
      const sb = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
      for (const v of poly) {
        sb.minX = Math.min(sb.minX, v.x);
        sb.minY = Math.min(sb.minY, v.y);
        sb.maxX = Math.max(sb.maxX, v.x);
        sb.maxY = Math.max(sb.maxY, v.y);
      }
      const near = [...placed, ...obstacles].filter((q) => rectsOverlap(q, sb));
      const freeHere = (e: Rect) => !near.some((q) => rectsOverlap(e, q));
      let best: { x: number; y: number; turned: boolean; w: number; h: number } | null = null;
      for (const [w, h, turned] of orients) {
        // Candidate corners: the scrap's own corners and edges, and the far sides of everything already there.
        const xs = new Set<number>(), ys = new Set<number>();
        const addX = (x: number) => xs.add(Math.round(x * 1e6) / 1e6);
        const addY = (y: number) => ys.add(Math.round(y * 1e6) / 1e6);
        for (const v of poly) {
          addX(v.x + gap);
          addX(v.x - w - gap);
          addY(v.y + gap);
          addY(v.y - h - gap);
        }
        for (const q of near) {
          addX(q.maxX + gap);
          addX(q.minX - w - gap);
          addY(q.maxY + gap);
          addY(q.minY - h - gap);
        }
        const cands: Vec[] = [];
        for (const y of ys) {
          // The part itself must stay on the bed, even where a scrap reaches past its edge.
          if (y - gap < sb.minY - EPS || y + h + gap > sb.maxY + EPS || y < -EPS || y + h > bed.h + EPS) continue;
          for (const x of xs) if (x - gap >= sb.minX - EPS && x + w + gap <= sb.maxX + EPS && x >= -EPS && x + w <= bed.w + EPS) cands.push({ x, y });
        }
        cands.sort((a, b) => a.y - b.y || a.x - b.x);
        for (const c of cands) {
          if (best && (c.y + h > best.y + best.h + EPS)) break;
          const e = { minX: c.x - gap, minY: c.y - gap, maxX: c.x + w + gap, maxY: c.y + h + gap };
          if (!freeHere(e) || !rectInPolygon(e, poly)) continue;
          if (!best || c.y + h < best.y + best.h - EPS || (Math.abs(c.y + h - best.y - best.h) <= EPS && c.x < best.x)) best = { x: c.x, y: c.y, turned, w, h };
          break;
        }
      }
      if (best) {
        out[pi] = { x: best.x, y: best.y, turned: best.turned };
        placed.push({ minX: best.x, minY: best.y, maxX: best.x + best.w, maxY: best.y + best.h });
        break;
      }
    }
  }
  return out;
}

/** Scraps to pack into: the selected ones, else every scrap in the document. */
export const targetScraps = (doc: Doc, ids: ReadonlySet<string>): SceneObject[] => {
  const picked = doc.objects.filter((o) => o.scrap && ids.has(o.id));
  return picked.length ? picked : doc.objects.filter((o) => o.scrap);
};

/**
 * Arrange the selected objects (scraps in the selection are never moved):
 * - "corner": a compact, near-square block starting at the machine's home corner;
 * - "here": the same block centred where the selection is now (kept on the bed);
 * - "scraps": into the scraps (objects flagged `scrap`), by bounding box, largest scrap and part first.
 * At least `gap` mm between boxes and from the edges. Parts that don't fit stay where they were; `left` counts them.
 */
export function autoArrange(doc: Doc, ids: ReadonlySet<string>, profile: MachineProfile, opt: ArrangeOptions): ArrangeResult {
  const gap = Number.isFinite(opt.gap) ? Math.max(0, opt.gap) : 0;
  const place = opt.place ?? "corner";
  const sel = doc.objects.filter((o) => ids.has(o.id) && !o.scrap);
  if (!sel.length) return { doc, left: 0, noParts: true };
  const flipX = profile.origin.endsWith("right"), flipY = profile.origin.startsWith("bottom");
  // Optionally turn each object to its tightest box first (about its own centre).
  const turned = new Map<string, SceneObject>();
  for (const o of sel) {
    let r = o;
    if (opt.rotate) {
      const deg = bestFitAngle(o);
      if (deg) {
        const b = objectBox(o), c = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
        r = { ...o, mat: mul(translate(c.x, c.y), mul(rotate((deg * Math.PI) / 180), mul(translate(-c.x, -c.y), o.mat))) };
      }
    }
    turned.set(o.id, r);
  }
  const out = new Map<string, SceneObject>();
  const finish = (left: number, extra: Partial<ArrangeResult> = {}): ArrangeResult => ({ doc: { ...doc, objects: doc.objects.map((o) => out.get(o.id) ?? o) }, left, ...extra });

  if (place === "scraps") {
    const scraps = targetScraps(doc, ids).map(scrapOutline).filter((p): p is Vec[] => !!p);
    if (!scraps.length) return { doc, left: 0, noScraps: true };
    const mx = (x: number) => (flipX ? profile.bedW - x : x), my = (y: number) => (flipY ? profile.bedH - y : y);
    const mp = (v: Vec): Vec => ({ x: mx(v.x), y: my(v.y) });
    const mr = (b: Rect): Rect => ({ minX: Math.min(mx(b.minX), mx(b.maxX)), maxX: Math.max(mx(b.minX), mx(b.maxX)), minY: Math.min(my(b.minY), my(b.maxY)), maxY: Math.max(my(b.minY), my(b.maxY)) });
    const obstacles = doc.objects.filter((o) => !o.scrap && !ids.has(o.id)).map((o) => objectBox(o)).filter((b) => Number.isFinite(b.minX)).map(mr);
    const parts = sel.map((o) => {
      const b = objectBox(turned.get(o.id)!);
      return { w: width(b), h: height(b) };
    });
    const spots = fillScraps(parts, scraps.map((p) => p.map(mp)), obstacles, gap, opt.rotate, { w: profile.bedW, h: profile.bedH });
    let left = 0;
    sel.forEach((o, i) => {
      const s = spots[i];
      if (!s) {
        left++;
        return;
      }
      let r = turned.get(o.id)!;
      if (s.turned) r = turnedAbout(r);
      const b = objectBox(r);
      const w = width(b), h = height(b);
      const x = flipX ? profile.bedW - (s.x + w) : s.x, y = flipY ? profile.bedH - (s.y + h) : s.y;
      out.set(o.id, moved(r, x - b.minX, y - b.minY));
    });
    return finish(left);
  }

  // Each box grows by the gap; the usable bed shrinks by one gap at the far edges (the near edges keep the gap too).
  const items: Item[] = sel
    .map((o) => {
      const b = objectBox(turned.get(o.id)!);
      return { o: turned.get(o.id)!, w: width(b) + gap, h: height(b) + gap };
    })
    .sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.w * b.h - a.w * a.h);
  const W = profile.bedW - gap, H = profile.bedH - gap;
  const lay = W > 0 && H > 0 ? compactLayout(items, W, H, opt.rotate, gap) : { placed: [], left: items, blockW: 0, blockH: 0 };
  // Where the block sits (bed mm, its top-left corner): at the home corner, or centred on the old selection.
  let left0 = gap, top0 = gap, mirror = true;
  if (place === "here" && lay.placed.length) {
    const sb = selectionBox(doc, new Set(sel.map((o) => o.id)))!;
    left0 = Math.min(Math.max((sb.minX + sb.maxX) / 2 - lay.blockW / 2, gap), profile.bedW - gap - lay.blockW);
    top0 = Math.min(Math.max((sb.minY + sb.maxY) / 2 - lay.blockH / 2, gap), profile.bedH - gap - lay.blockH);
    mirror = false;
  }
  for (const p of lay.placed) {
    const o = p.turned ? turnedAbout(p.o) : p.o;
    const b = objectBox(o);
    // At the corner the packing space starts at home: mirror the coordinates for right / bottom origins.
    const x = mirror && flipX ? profile.bedW - gap - p.x - width(b) : left0 + p.x;
    const y = mirror && flipY ? profile.bedH - gap - p.y - height(b) : top0 + p.y;
    out.set(o.id, moved(o, x - b.minX, y - b.minY));
  }
  return finish(lay.left.length);
}

/**
 * Mark the selection as scrap, or unmark it when every selected scrap-capable object already is one. Only objects
 * with a closed outline can be scraps. `marked` is the new state, or null when nothing in the selection can be one.
 */
export function toggleScrap(doc: Doc, ids: ReadonlySet<string>): { doc: Doc; marked: boolean | null } {
  const sel = doc.objects.filter((o) => ids.has(o.id) && (o.scrap || canBeScrap(o)));
  if (!sel.length) return { doc, marked: null };
  const marked = !sel.every((o) => o.scrap);
  const hit = new Set(sel.map((o) => o.id));
  return {
    doc: {
      ...doc,
      objects: doc.objects.map((o) => {
        if (!hit.has(o.id)) return o;
        if (marked) return { ...o, scrap: true };
        const { scrap: _s, ...rest } = o;
        return rest;
      }),
    },
    marked,
  };
}
