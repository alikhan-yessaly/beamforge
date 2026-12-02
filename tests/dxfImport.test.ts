import { describe, expect, it } from "vitest";
import type { DxfResult } from "../src/dxf/parse";
import type { Polyline } from "../src/geom/geom";
import { dxfParts } from "../src/scene/dxfParts";
import { importDxfParsed, suggestDxfUnits } from "../src/scene/importDxf";
import type { MachineProfile } from "../src/scene/model";

const bed = { bedW: 1300, bedH: 900 };
const prof: MachineProfile = { name: "t", ...bed, origin: "top-left", travelSpeed: 100, accel: 2000 };
const rect = (x: number, y: number, w: number, h: number): Polyline => ({ closed: true, points: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] });
const line = (x1: number, y1: number, x2: number, y2: number): Polyline => ({ closed: false, points: [{ x: x1, y: y1 }, { x: x2, y: y2 }] });
const res = (paths: Polyline[], unitScale: number, units = "mm"): DxfResult => ({ paths: paths.map((p) => ({ ...p, color: "#000000", layer: "0", segs: null })), unitScale, units, warnings: [] });

describe("dxfParts", () => {
  it("keeps a square with a hole as one part", () => expect(dxfParts([rect(0, 0, 100, 100), rect(30, 30, 20, 20)])).toEqual([[0, 1]]));
  it("splits two separate squares", () => expect(dxfParts([rect(0, 0, 10, 10), rect(50, 0, 10, 10)])).toEqual([[0], [1]]));
  it("joins an open line inside a square", () => expect(dxfParts([rect(0, 0, 100, 100), line(10, 10, 90, 90)])).toEqual([[0, 1]]));
  it("makes a lone open line its own part", () => expect(dxfParts([rect(0, 0, 10, 10), line(50, 50, 80, 80)])).toEqual([[0], [1]]));
  it("keeps square in square in square as one part", () => expect(dxfParts([rect(0, 0, 100, 100), rect(10, 10, 80, 80), rect(20, 20, 60, 60)])).toEqual([[0, 1, 2]]));
  const lineSquare = (x: number, y: number, s: number) => [line(x, y, x + s, y), line(x + s, y, x + s, y + s), line(x, y + s, x + s, y + s), line(x, y + s, x, y)];
  it("chains loose lines into one outline", () => expect(dxfParts(lineSquare(0, 0, 10))).toEqual([[0, 1, 2, 3]]));
  it("keeps a hole inside a line-drawn outline", () => expect(dxfParts([...lineSquare(0, 0, 100), rect(40, 40, 10, 10)])).toEqual([[0, 1, 2, 3, 4]]));
  it("splits two line-drawn squares", () => expect(dxfParts([...lineSquare(0, 0, 10), ...lineSquare(50, 0, 10)])).toEqual([[0, 1, 2, 3], [4, 5, 6, 7]]));
  it("puts a line-drawn hole with its outer outline", () => expect(dxfParts([rect(0, 0, 100, 100), ...lineSquare(40, 40, 10)])).toEqual([[0, 1, 2, 3, 4]]));
  it("finds the outer outline even when it comes last", () => expect(dxfParts([rect(20, 20, 60, 60), rect(0, 0, 100, 100)])).toEqual([[0, 1]]));
});

describe("suggestDxfUnits", () => {
  it("declared m but drawn in mm → mm", () => {
    const s = suggestDxfUnits(res([rect(0, 0, 152, 90)], 1000, "m"), bed);
    expect(s.unit).toBe("mm");
    expect(s.reason).toBe("big");
    expect(s.w).toBe(152000);
  });
  it("declared mm that fits stays mm", () => expect(suggestDxfUnits(res([rect(0, 0, 152, 90)], 1), bed)).toMatchObject({ unit: "mm", reason: "kept" }));
  it("unitless 0.3 × 0.2 → m", () => expect(suggestDxfUnits(res([rect(0, 0, 0.3, 0.2)], 1, "unitless"), bed)).toMatchObject({ unit: "m", reason: "tiny" }));
  it("declared m, 36 × 24 drawn in inches → in", () => expect(suggestDxfUnits(res([rect(0, 0, 36, 24)], 1000, "m"), bed).unit).toBe("in"));
  it("keeps the file's units when nothing fits", () => expect(suggestDxfUnits(res([rect(0, 0, 5000, 5000)], 1), bed).reason).toBe("kept"));
});

describe("importDxfParsed", () => {
  const r = res([rect(0, 0, 100, 100), rect(30, 30, 20, 20), rect(300, 0, 50, 50)], 1);
  it("one object by default, centred on the bed", () => {
    const o = importDxfParsed(r, "d", prof, { unitScale: 1, scale: 1, separate: false });
    expect(o.objects).toHaveLength(1);
    expect(o.objects[0]!.mat[4]).toBeCloseTo((1300 - 350) / 2);
  });
  it("separate parts keep relative positions and names", () => {
    const o = importDxfParsed(r, "d", prof, { unitScale: 1, scale: 1, separate: true });
    expect(o.objects.map((x) => x.name)).toEqual(["d 1", "d 2"]);
    expect(o.objects[1]!.mat[4]! - o.objects[0]!.mat[4]!).toBeCloseTo(300);
    expect(o.objects[0]!.paths).toHaveLength(2);
  });
  it("applies units and scale, and warns when oversized", () => {
    const o = importDxfParsed(r, "d", prof, { unitScale: 10, scale: 0.5, separate: false });
    expect(o.w).toBeCloseTo(1750);
    expect(o.warnings.join()).toMatch(/larger than the bed/);
  });
});
