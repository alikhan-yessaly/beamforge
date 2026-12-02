import { type DxfResult, parseDxf } from "../dxf/parse";
import { t } from "../i18n";
import { type Seg, type Vec, pathsBox, translate } from "../geom/geom";
import { dxfParts } from "./dxfParts";
import { type MachineProfile, type SceneObject, type ScenePath, newId } from "./model";

export interface ImportResult {
  object: SceneObject | null;
  warnings: string[];
}

/** Drawing units the import dialog offers, with millimetres per unit. */
export const DXF_UNITS = [
  { id: "mm", mm: 1 },
  { id: "cm", mm: 10 },
  { id: "m", mm: 1000 },
  { id: "in", mm: 25.4 },
  { id: "ft", mm: 304.8 },
] as const;
export type DxfUnitId = (typeof DXF_UNITS)[number]["id"];

export interface DxfImportOptions {
  /** Millimetres per drawing unit. */
  unitScale: number;
  /** Extra factor on top of the units (1 = 100 %). */
  scale: number;
  /** One object per part instead of one for the whole drawing. */
  separate: boolean;
}

export interface DxfObjects {
  objects: SceneObject[];
  warnings: string[];
  /** Size of the whole drawing in mm after units and scale. */
  w: number;
  h: number;
}

/** Size of the drawing in drawing units. */
export function dxfExtent(r: Pick<DxfResult, "paths">): { w: number; h: number } {
  if (!r.paths.length) return { w: 0, h: 0 };
  const b = pathsBox(r.paths);
  return { w: b.maxX - b.minX, h: b.maxY - b.minY };
}

export interface UnitSuggestion {
  /** Unit to preselect: a DXF_UNITS id, or "file" when the file's own unit is not in the list. */
  unit: DxfUnitId | "file";
  /** "kept": the file's units look right; "big": too large at the declared units; "tiny": too small. */
  reason: "kept" | "big" | "tiny";
  /** The drawing's size at the file's declared units, mm. */
  w: number;
  h: number;
}

/**
 * Which unit to preselect: the file's own when the drawing fits the bed at it; else the largest listed unit that
 * is smaller and makes it fit (a drawing in mm declared as metres); for a speck under 1 mm, the largest listed
 * unit that is larger and makes it fit (unitless metres or inches).
 */
export function suggestDxfUnits(r: Pick<DxfResult, "paths" | "unitScale">, bed: { bedW: number; bedH: number }): UnitSuggestion {
  const e = dxfExtent(r);
  const k = r.unitScale;
  const w = e.w * k;
  const h = e.h * k;
  const declared: UnitSuggestion["unit"] = DXF_UNITS.find((u) => u.mm === k)?.id ?? "file";
  const kept: UnitSuggestion = { unit: declared, reason: "kept", w, h };
  if (!(e.w > 0 || e.h > 0)) return kept;
  const fits = (mm: number) => e.w * mm <= bed.bedW && e.h * mm <= bed.bedH;
  const best = (list: { id: DxfUnitId; mm: number }[]) => [...list].sort((a, b) => b.mm - a.mm).find((u) => fits(u.mm));
  if (!fits(k)) {
    const u = best(DXF_UNITS.filter((u) => u.mm < k));
    return u ? { unit: u.id, reason: "big", w, h } : kept;
  }
  if (Math.max(w, h) < 1) {
    const u = best(DXF_UNITS.filter((u) => u.mm > k));
    return u && Math.max(e.w, e.h) * u.mm >= 1 ? { unit: u.id, reason: "tiny", w, h } : kept;
  }
  return kept;
}

/**
 * Parsed DXF → scene objects: converts to mm, flips Y (DXF is Y-up), centres the drawing on the bed. One object for
 * the whole drawing, or one per part (positions relative to each other kept), each with its own top-left origin.
 */
export function importDxfParsed(r: DxfResult, name: string, profile: MachineProfile, o: DxfImportOptions): DxfObjects {
  const k = o.unitScale * o.scale;
  // The explicit unit choice replaces the parser's "assumed millimetres" note.
  const warnings = r.warnings.filter((w) => !w.startsWith("Drawing has no units"));
  const paths = r.paths.map((p) => ({ color: p.color, closed: p.closed, points: p.points.map((v) => ({ x: v.x * k, y: -v.y * k })) }));
  if (paths.length === 0) return { objects: [], warnings: [...warnings, t("No drawable entities found")], w: 0, h: 0 };
  const b = pathsBox(paths);
  const w = b.maxX - b.minX;
  const h = b.maxY - b.minY;
  const bedX = (profile.bedW - w) / 2;
  const bedY = (profile.bedH - h) / 2;
  // A local-coordinate object for the given path indices, with its origin at their top-left.
  const build = (idx: number[], label: string): SceneObject => {
    const pb = pathsBox(idx.map((i) => paths[i]!));
    const f = (v: Vec): Vec => ({ x: v.x * k - pb.minX, y: -v.y * k - pb.minY });
    const seg = (s: Seg): Seg => (s.kind === "line" ? { kind: "line", a: f(s.a), b: f(s.b) } : s.kind === "arc" ? { kind: "arc", a: f(s.a), m: f(s.m), b: f(s.b) } : { kind: "circle", c: f(s.c), r: s.r * k });
    const local: ScenePath[] = idx.map((i) => {
      const p = paths[i]!;
      const segs = r.paths[i]!.segs;
      return { ...p, points: p.points.map((v) => ({ x: v.x - pb.minX, y: v.y - pb.minY })), segs: segs ? segs.map(seg) : null };
    });
    return { id: newId(), name: label, paths: local, mat: translate(bedX + pb.minX - b.minX, bedY + pb.minY - b.minY) };
  };
  const parts = o.separate ? dxfParts(paths) : [paths.map((_, i) => i)];
  const objects = parts.map((idx, n) => build(idx, parts.length === 1 ? name : `${name} ${n + 1}`));
  if (w > profile.bedW || h > profile.bedH) warnings.push(t("Drawing is {w} × {h} mm, larger than the bed", { w: w.toFixed(1), h: h.toFixed(1) }));
  return { objects, warnings, w, h };
}

/** Parse a DXF into one scene object with the file's own units (like LightBurn's grouped import). */
export function importDxf(text: string, name: string, profile: MachineProfile): ImportResult {
  const r = parseDxf(text);
  const { objects, warnings } = importDxfParsed(r, name, profile, { unitScale: r.unitScale, scale: 1, separate: false });
  return { object: objects[0] ?? null, warnings };
}
