import { describe, expect, it } from "vitest";
import { mul, rotate, translate } from "../src/geom/geom";
import type { Doc, MachineProfile, SceneObject } from "../src/scene/model";
import { autoArrange, bestFitAngle, distribute, linearArray, toggleScrap } from "../src/scene/arrange";
import { buildJob } from "../src/job/build";
import { colorsInUse, withoutScraps } from "../src/job/layers";
import { objectBox } from "../src/scene/ops";

const rect = (id: string, w: number, h: number, x = 0, y = 0): SceneObject => ({
  id,
  name: id,
  mat: translate(x, y),
  paths: [{ color: "#000000", closed: true, points: [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }] }],
});
const bed = (origin: MachineProfile["origin"] = "top-left", bedW = 600, bedH = 400): MachineProfile => ({ name: "t", bedW, bedH, origin, travelSpeed: 100, accel: 2000 });
const doc = (...objects: SceneObject[]): Doc => ({ objects, layers: [] });
const box = (d: Doc, id: string) => objectBox(d.objects.find((o) => o.id === id)!);
const r2 = (n: number) => Math.round(n * 100) / 100;
const overlap = (d: Doc, gap: number) => {
  const bs = d.objects.map(objectBox);
  for (let i = 0; i < bs.length; i++)
    for (let j = i + 1; j < bs.length; j++) {
      const a = bs[i]!, b = bs[j]!;
      if (a.minX < b.maxX + gap - 1e-6 && b.minX < a.maxX + gap - 1e-6 && a.minY < b.maxY + gap - 1e-6 && b.minY < a.maxY + gap - 1e-6) return true;
    }
  return false;
};

describe("distribute", () => {
  const d = doc(rect("a", 10, 10, 0, 0), rect("c", 30, 10, 100, 5), rect("b", 20, 10, 40, 20));
  const all = new Set(["a", "b", "c"]);

  it("puts a set gap between neighbours in their order along x, first one fixed", () => {
    const r = distribute(d, all, "x", 5);
    expect([box(r, "a").minX, box(r, "b").minX, box(r, "c").minX]).toEqual([0, 15, 40]);
    expect(box(r, "b").minY).toBe(20); // the other axis is untouched
  });

  it("spaces evenly between the outer two with no gap set", () => {
    const r = distribute(d, all, "x", null);
    expect(box(r, "a").minX).toBe(0);
    expect(box(r, "c").maxX).toBe(130);
    expect(r2(box(r, "b").minX - box(r, "a").maxX)).toBe(r2(box(r, "c").minX - box(r, "b").maxX));
  });

  it("works along y and needs two objects", () => {
    const y = distribute(d, all, "y", 0);
    expect([box(y, "a").minY, box(y, "c").minY, box(y, "b").minY]).toEqual([0, 10, 20]);
    expect(distribute(d, new Set(["a"]), "x", 5)).toBe(d);
  });
});

describe("linear pattern on the bed", () => {
  it("copies the selection as a block into a grid with gaps", () => {
    const r = linearArray(doc(rect("a", 10, 5, 0, 0), rect("b", 10, 5, 20, 0)), new Set(["a", "b"]), 3, 2, 2, 1);
    if ("error" in r) throw new Error(r.error);
    expect(r.doc.objects).toHaveLength(12);
    expect(r.ids.size).toBe(12);
    // Block is 30 × 5: steps of 32 and 6.
    const xs = [...new Set(r.doc.objects.map((o) => objectBox(o).minX))].sort((p, q) => p - q);
    expect(xs).toEqual([0, 20, 32, 52, 64, 84]);
    expect([...new Set(r.doc.objects.map((o) => objectBox(o).minY))].sort((p, q) => p - q)).toEqual([0, 6]);
    expect(new Set(r.doc.objects.map((o) => o.id)).size).toBe(12);
  });

  it("refuses an empty selection or too many copies", () => {
    expect("error" in linearArray(doc(rect("a", 1, 1)), new Set(), 2, 2, 0, 0)).toBe(true);
    expect("error" in linearArray(doc(rect("a", 1, 1)), new Set(["a"]), 100, 100, 0, 0)).toBe(true);
  });
});

describe("auto arrange", () => {
  it("packs from the home corner with the minimum gap, without overlaps", () => {
    const objs = Array.from({ length: 12 }, (_, i) => rect(`r${i}`, 20 + (i % 4) * 15, 10 + (i % 3) * 12, 300 + i * 7, 200 - i * 3));
    const r = autoArrange(doc(...objs), new Set(objs.map((o) => o.id)), bed(), { gap: 3, rotate: false });
    expect(r.left).toBe(0);
    expect(overlap(r.doc, 3)).toBe(false);
    for (const o of r.doc.objects) {
      const b = objectBox(o);
      expect(b.minX).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(b.minY).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(b.maxX).toBeLessThanOrEqual(597 + 1e-9);
    }
    expect(Math.min(...r.doc.objects.map((o) => objectBox(o).minX))).toBeCloseTo(3);
  });

  it("starts at the right edge for a top-right origin", () => {
    const r = autoArrange(doc(rect("a", 50, 20, 100, 100)), new Set(["a"]), bed("top-right"), { gap: 2, rotate: false });
    expect(box(r.doc, "a")).toEqual({ minX: 548, minY: 2, maxX: 598, maxY: 22 });
  });

  it("leaves what doesn't fit where it was and counts it", () => {
    const r = autoArrange(doc(rect("big", 500, 300), rect("huge", 700, 50, 10, 10)), new Set(["big", "huge"]), bed(), { gap: 0, rotate: false });
    expect(r.left).toBe(1);
    expect(box(r.doc, "huge").minX).toBe(10);
  });

  it("turns a part that only fits sideways when rotation is on", () => {
    const tall = rect("t", 30, 500);
    expect(autoArrange(doc(tall), new Set(["t"]), bed(), { gap: 0, rotate: false }).left).toBe(1);
    const r = autoArrange(doc(tall), new Set(["t"]), bed(), { gap: 0, rotate: true });
    expect(r.left).toBe(0);
    const b = box(r.doc, "t");
    expect(r2(b.maxX - b.minX)).toBe(500);
    expect(r2(b.maxY - b.minY)).toBe(30);
  });

  it("finds the angle that un-tilts a rotated rectangle", () => {
    const o = rect("a", 40, 10);
    const tilted = { ...o, mat: mul(rotate((30 * Math.PI) / 180), o.mat) };
    // Turning by −30° (150°) or +60° squares it up again.
    expect([60, 150]).toContain(Math.round(bestFitAngle(tilted)));
    const r = autoArrange(doc(tilted), new Set(["a"]), bed(), { gap: 0, rotate: true });
    const b = box(r.doc, "a");
    expect(r2((b.maxX - b.minX) * (b.maxY - b.minY))).toBeCloseTo(400, 0);
  });

  it("packs ten small parts into a near-square block at the home corner, not a line", () => {
    const objs = Array.from({ length: 10 }, (_, i) => rect(`p${i}`, 20, 20, 500 + i * 30, 500));
    const r = autoArrange(doc(...objs), new Set(objs.map((o) => o.id)), bed("top-left", 1300, 900), { gap: 2, rotate: false });
    expect(r.left).toBe(0);
    expect(overlap(r.doc, 2)).toBe(false);
    const bs = r.doc.objects.map(objectBox);
    expect(Math.min(...bs.map((b) => b.minX))).toBeCloseTo(2);
    expect(Math.min(...bs.map((b) => b.minY))).toBeCloseTo(2);
    expect(Math.max(...bs.map((b) => b.maxX))).toBeLessThan(200);
    expect(Math.max(...bs.map((b) => b.maxY))).toBeLessThan(200);
    // Same block again: deterministic.
    expect(autoArrange(doc(...objs), new Set(objs.map((o) => o.id)), bed("top-left", 1300, 900), { gap: 2, rotate: false }).doc).toEqual(r.doc);
  });

  it("starts the compact block at the bottom-right for a bottom-right origin", () => {
    const objs = Array.from({ length: 4 }, (_, i) => rect(`p${i}`, 20, 20, i * 30, 0));
    const r = autoArrange(doc(...objs), new Set(objs.map((o) => o.id)), bed("bottom-right", 1300, 900), { gap: 2, rotate: false });
    const bs = r.doc.objects.map(objectBox);
    expect(Math.max(...bs.map((b) => b.maxX))).toBeCloseTo(1298);
    expect(Math.max(...bs.map((b) => b.maxY))).toBeCloseTo(898);
  });

  it("packs the compact block where the selection is now", () => {
    const objs = Array.from({ length: 6 }, (_, i) => rect(`p${i}`, 20, 20, 600 + (i % 3) * 100, 300 + Math.floor(i / 3) * 100));
    const d = doc(...objs, rect("other", 10, 10, 5, 5));
    const ids = new Set(objs.map((o) => o.id));
    const before = objs.map(objectBox);
    const cx = (Math.min(...before.map((b) => b.minX)) + Math.max(...before.map((b) => b.maxX))) / 2;
    const cy = (Math.min(...before.map((b) => b.minY)) + Math.max(...before.map((b) => b.maxY))) / 2;
    const r = autoArrange(d, ids, bed("top-left", 1300, 900), { gap: 2, rotate: false, place: "here" });
    expect(r.left).toBe(0);
    const bs = r.doc.objects.filter((o) => ids.has(o.id)).map(objectBox);
    const bx = (Math.min(...bs.map((b) => b.minX)) + Math.max(...bs.map((b) => b.maxX))) / 2;
    const by = (Math.min(...bs.map((b) => b.minY)) + Math.max(...bs.map((b) => b.maxY))) / 2;
    expect(bx).toBeCloseTo(cx, 3);
    expect(by).toBeCloseTo(cy, 3);
    expect(box(r.doc, "other").minX).toBe(5); // not selected: untouched
  });

  it("keeps the compact block on the bed when the selection is near an edge", () => {
    const objs = Array.from({ length: 6 }, (_, i) => rect(`p${i}`, 20, 20, 1 + i, 1));
    const r = autoArrange(doc(...objs), new Set(objs.map((o) => o.id)), bed("top-left", 1300, 900), { gap: 3, rotate: false, place: "here" });
    for (const o of r.doc.objects) {
      const b = objectBox(o);
      expect(b.minX).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(b.minY).toBeGreaterThanOrEqual(3 - 1e-9);
    }
  });
});

describe("scraps", () => {
  const scrap = (o: SceneObject): SceneObject => ({ ...o, scrap: true });
  const l = (id: string, pts: [number, number][]): SceneObject => ({
    id,
    name: id,
    mat: translate(0, 0),
    paths: [{ color: "#000000", closed: true, points: pts.map(([x, y]) => ({ x, y })) }],
  });
  const into = (d: Doc, ids: string[], origin: MachineProfile["origin"] = "top-left", rotateOpt = false, gap = 2) =>
    autoArrange(d, new Set(ids), bed(origin, 600, 400), { gap, rotate: rotateOpt, place: "scraps" });

  it("keeps parts on the bed where a scrap reaches past its edge", () => {
    const d = doc(scrap(rect("s", 200, 100, 550, 0)), rect("a", 40, 30), rect("b", 40, 30));
    const r = into(d, ["a", "b"]);
    expect(r.left).toBe(0);
    for (const id of ["a", "b"]) expect(box(r.doc, id).maxX).toBeLessThanOrEqual(600);
  });

  it("fills a rectangular scrap from its corner nearest home, keeping the gap from its edge", () => {
    const d = doc(scrap(rect("s", 100, 60, 200, 100)), rect("a", 40, 30), rect("b", 40, 30));
    const r = into(d, ["a", "b"]);
    expect(r.left).toBe(0);
    expect(box(r.doc, "a")).toEqual({ minX: 202, minY: 102, maxX: 242, maxY: 132 });
    expect(box(r.doc, "b")).toEqual({ minX: 244, minY: 102, maxX: 284, maxY: 132 });
    expect(box(r.doc, "s")).toEqual({ minX: 200, minY: 100, maxX: 300, maxY: 160 }); // the scrap itself doesn't move
  });

  it("mirrors for a top-right origin: fills from the scrap's top-right corner", () => {
    const d = doc(scrap(rect("s", 100, 60, 200, 100)), rect("a", 40, 30));
    const r = into(d, ["a"], "top-right");
    expect(box(r.doc, "a")).toEqual({ minX: 258, minY: 102, maxX: 298, maxY: 132 });
    const q = into(d, ["a"], "bottom-left");
    expect(box(q.doc, "a")).toEqual({ minX: 202, minY: 128, maxX: 242, maxY: 158 });
  });

  it("uses only the parts of an L-shaped scrap that are really inside", () => {
    // L: 100 wide at the top (40 tall), then a 40 wide leg down to 100.
    const d = doc(scrap(l("L", [[0, 0], [100, 0], [100, 40], [40, 40], [40, 100], [0, 100]])), rect("a", 60, 30), rect("b", 30, 50), rect("c", 60, 30, 300, 300));
    const r = into(d, ["a", "b", "c"], "top-left", false, 2);
    expect(r.left).toBe(1); // c (60 × 30) fits only along the top bar, where a already is
    const a = box(r.doc, "a"), b = box(r.doc, "b");
    expect(a).toEqual({ minX: 2, minY: 2, maxX: 62, maxY: 32 });
    // b (30 × 50) can only go in the leg: x 2..32, below a.
    expect(b.maxX).toBeLessThanOrEqual(38 + 1e-9);
    expect(b.minY).toBeGreaterThanOrEqual(34 - 1e-9);
    expect(b.maxY).toBeLessThanOrEqual(98 + 1e-9);
  });

  it("doesn't place a part across the notch of an L-shaped scrap", () => {
    const d = doc(scrap(l("L", [[0, 0], [100, 0], [100, 40], [40, 40], [40, 100], [0, 100]])), rect("w", 90, 80));
    expect(into(d, ["w"]).left).toBe(1);
  });

  it("keeps clear of objects already lying on the scrap", () => {
    const d = doc(scrap(rect("s", 100, 60, 200, 100)), rect("fixed", 40, 60, 200, 100), rect("a", 40, 30));
    const r = into(d, ["a"]);
    expect(r.left).toBe(0);
    expect(box(r.doc, "a").minX).toBeGreaterThanOrEqual(242 - 1e-9); // 2 mm clear of the part on the left edge
    expect(box(r.doc, "fixed").minX).toBe(200);
    expect(overlap(withoutScraps(r.doc), 2)).toBe(false);
  });

  it("overflows into the next scrap, largest scrap first, and counts what fits nowhere", () => {
    const d = doc(scrap(rect("small", 56, 56, 400, 300)), scrap(rect("big", 60, 60, 100, 100)), rect("a", 50, 50), rect("b", 50, 50), rect("c", 50, 50));
    const r = into(d, ["a", "b", "c"]);
    expect(r.left).toBe(1);
    const inside = (id: string, s: string) => {
      const b = box(r.doc, id), q = box(r.doc, s);
      return b.minX >= q.minX && b.maxX <= q.maxX && b.minY >= q.minY && b.maxY <= q.maxY;
    };
    expect(inside("a", "big")).toBe(true); // the first part goes into the largest scrap
    expect(inside("b", "small")).toBe(true); // the big one is full: the second goes to the small one
    expect(box(r.doc, "c").minX).toBe(0); // the third fits nowhere: untouched
  });

  it("puts a second part into the next scrap when the first is full", () => {
    const d = doc(scrap(rect("one", 54, 54, 100, 100)), scrap(rect("two", 54, 54, 300, 100)), rect("a", 50, 50), rect("b", 50, 50));
    const r = into(d, ["a", "b"]);
    expect(r.left).toBe(0);
    expect(box(r.doc, "a").minX).toBe(102);
    expect(box(r.doc, "b").minX).toBe(302);
  });

  it("reports nothing fits when the parts are bigger than every scrap", () => {
    const d = doc(scrap(rect("s", 30, 30, 100, 100)), rect("a", 40, 40), rect("b", 35, 20));
    const r = into(d, ["a", "b"]);
    expect(r.left).toBe(2);
    expect(box(r.doc, "a").minX).toBe(0);
  });

  it("uses only the selected scraps when the selection has some, and can turn parts to fit", () => {
    const d = doc(scrap(rect("s1", 100, 100, 100, 100)), scrap(rect("s2", 100, 40, 300, 100)), rect("a", 30, 80));
    const r = into(d, ["a", "s2"], "top-left", true);
    expect(r.left).toBe(0);
    const b = box(r.doc, "a");
    expect(b.minX).toBeGreaterThanOrEqual(302 - 1e-9); // in s2, turned sideways
    expect(b.maxX - b.minX).toBeCloseTo(80);
    expect(box(r.doc, "s2").minX).toBe(300);
  });

  it("says so when there is no scrap", () => {
    const r = into(doc(rect("a", 10, 10)), ["a"]);
    expect(r.noScraps).toBe(true);
    expect(r.left).toBe(0);
  });

  it("marks and unmarks closed outlines as scrap, and refuses open ones", () => {
    const open: SceneObject = { id: "o", name: "o", mat: translate(0, 0), paths: [{ color: "#000000", closed: false, points: [{ x: 0, y: 0 }, { x: 5, y: 5 }] }] };
    const d = doc(rect("a", 10, 10), open);
    expect(toggleScrap(d, new Set(["o"])).marked).toBeNull();
    const m = toggleScrap(d, new Set(["a", "o"]));
    expect(m.marked).toBe(true);
    expect(m.doc.objects.map((o) => !!o.scrap)).toEqual([true, false]);
    const u = toggleScrap(m.doc, new Set(["a"]));
    expect(u.marked).toBe(false);
    expect(u.doc.objects[0]!.scrap).toBeUndefined();
  });

  it("never reaches the job, its layers or the estimate's input", () => {
    const part = rect("part", 20, 20, 10, 10);
    const orange: SceneObject = { ...rect("mat", 300, 200, 0, 0), scrap: true, paths: [{ color: "#ff0000", closed: true, points: [{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 200 }, { x: 0, y: 200 }] }] };
    const withScrap = doc(part, orange);
    const opts = { mode: "absolute", innerFirst: true } as const;
    const a = buildJob(withScrap, bed("top-left", 600, 400), opts);
    const b = buildJob(doc(part), bed("top-left", 600, 400), opts);
    expect(a.input).toEqual(b.input);
    expect(a.toolpath.segments).toEqual(b.toolpath.segments);
    expect(colorsInUse(withScrap)).toEqual(["#000000"]);
    expect(withoutScraps(withScrap).objects).toHaveLength(1);
    expect(() => buildJob(doc(orange), bed("top-left", 600, 400), opts)).toThrow();
  });
});
