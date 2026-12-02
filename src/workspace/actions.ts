import { msg, t, tp } from "../i18n";
import { translate } from "../geom/geom";
import { appMode, enterPrepare } from "./mode";
import { signal } from "@preact/signals";
import type { SceneObject } from "../scene/model";
import { importDxfParsed } from "../scene/importDxf";
import { parseDxf } from "../dxf/parse";
import { parseSvg } from "../import/svg";
import { parseHpgl } from "../import/hpgl";
import { looksLikePdf, openPdf } from "../import/pdf";
import { cdrPreview } from "../import/cdr";
import { decodeImage } from "../import/raster";
import { type ImportOutcome, askDxfImport, askRasterImport, askVectorImport } from "./ImportDialog";
import { openExport } from "./ExportDialog";
import { NEW_FILL_LAYER, updateLayer } from "../job/layers";
import type { Doc } from "../scene/model";
import {
  centerOnBed,
  duplicateSelected,
  pasteObjects,
  groupSelected,
  mirror,
  removeSelected,
  transformSelected,
  ungroupSelected,
  rotateAbout,
  boxCenter,
  selectionBox,
} from "../scene/ops";
import { commit, doc, notify, prefs, profile, redo, selBox, selection, undo } from "../scene/store";
import { togglePreview } from "./job";
import { allNames, cleanName, nextNumberedName } from "../scene/names";
import { isJogKey } from "./keyboardJog";
import { shortcutsOpen } from "./ShortcutSheet";
import { sketchKey } from "./sketch/controller";
import { session as sketchSession } from "./sketch/state";
import { openProject, openProjectFile, saveProject, saveProjectAs } from "../project/state";
import { PROJECT_EXT } from "../project/format";
import type { VectorImport } from "../import/types";
import { fitBed, fitBox, view } from "./view";
import { assignMode, visibleDocument } from "../job/layers";
import { toggleScrap } from "../scene/arrange";
import type { LayerMode } from "../scene/model";
import { fillTool, stopFillTool, toggleFillTool } from "./fillTool";

/** File types Import accepts (the file picker's filter). */
export const IMPORT_ACCEPT = ".dxf,.svg,.svgz,.pdf,.ai,.plt,.hpgl,.hgl,.cdr,.png,.jpg,.jpeg,.bmp,.gif,.webp,.avif,.heic,.heif";

const RASTER = /\.(png|jpe?g|bmp|gif|webp|avif|heic|heif)$/i;

/** Add what an import produced: objects (selected afterwards) and the fill layers it needs. */
function addImported(file: string, out: ImportOutcome): void {
  out.warnings.forEach((w) => notify(t("{file}: {message}", { file, message: t(w) }), "warn"));
  if (!out.objects.length) return;
  let next: Doc = { ...doc.value, objects: [...doc.value.objects, ...out.objects] };
  for (const color of out.fillLayers) {
    const stored = (next.layers ?? []).find((l) => l.color === color);
    if (!stored || (stored.mode ?? "cut") === "cut") next = updateLayer(next, color, stored ? { mode: "fill", fill: stored.fill ?? NEW_FILL_LAYER.fill } : NEW_FILL_LAYER);
  }
  commit(next);
  selection.value = new Set(out.objects.map((o) => o.id));
  const paths = out.objects.reduce((n, o) => n + o.paths.length, 0);
  notify(tp(["Imported {file} ({n} path)", "Imported {file} ({n} paths)"], paths, { file }));
}

/** An empty or unreadable drawing is reported instead of opening an empty import dialog. */
function hasShapes(vi: VectorImport): VectorImport {
  if (!vi.paths.length) throw new Error(vi.warnings[0] ?? msg("The file has no shapes to import."));
  return vi;
}

async function importOne(f: File): Promise<void> {
  // A file without a name of its own ("".dxf, a pasted blob) gets the next "Sketch N".
  const name = cleanName(f.name.replace(/\.[^.]+$/, "")) ?? nextNumberedName(allNames(doc.value.objects), t("Sketch {n}"));
  const lower = f.name.toLowerCase();
  if (lower.endsWith(PROJECT_EXT)) {
    await openProjectFile(f);
    return;
  }
  if (lower.endsWith(".dxf")) {
    const parsed = parseDxf(await f.text());
    if (!parsed.paths.length) {
      // Nothing to preview: report it instead of opening an empty dialog.
      const { warnings } = importDxfParsed(parsed, name, profile.value, { unitScale: parsed.unitScale, scale: 1, separate: false });
      addImported(f.name, { objects: [], fillLayers: [], warnings });
      return;
    }
    const out = await askDxfImport(name, parsed);
    if (out) addImported(f.name, out);
    return;
  }
  if (lower.endsWith(".eps") || lower.endsWith(".ps")) throw new Error(t("EPS/PostScript can't be read in the browser: save the drawing as PDF or SVG and import that."));
  if (lower.endsWith(".svg") || lower.endsWith(".svgz")) {
    let text: string;
    if (lower.endsWith(".svgz")) {
      const stream = f.stream().pipeThrough(new DecompressionStream("gzip"));
      text = await new Response(stream).text();
    } else text = await f.text();
    const out = await askVectorImport(name, hasShapes(parseSvg(text)));
    if (out) addImported(f.name, out);
    return;
  }
  if (/\.(plt|hpgl|hgl)$/.test(lower)) {
    const out = await askVectorImport(name, hasShapes(parseHpgl(await f.text())));
    if (out) addImported(f.name, out);
    return;
  }
  if (lower.endsWith(".pdf") || lower.endsWith(".ai")) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (!looksLikePdf(bytes)) throw new Error(t("This Illustrator file has no PDF inside: in Illustrator, save it with “Create PDF Compatible File” on, or save as PDF or SVG."));
    const pdf = await openPdf(bytes);
    const out = await askVectorImport(name, await pdf.read(1), pdf);
    if (out) addImported(f.name, out);
    return;
  }
  if (lower.endsWith(".cdr")) {
    const preview = await cdrPreview(new Uint8Array(await f.arrayBuffer()));
    const img = await decodeImage(preview.image, f.name);
    const out = await askRasterImport(name, img, msg("CorelDRAW files are closed: this is the preview picture saved inside the file, traced. For exact vectors, export SVG or PDF from CorelDRAW."));
    if (out) addImported(f.name, out);
    return;
  }
  if (RASTER.test(lower) || f.type.startsWith("image/")) {
    const img = await decodeImage(f, f.name);
    const out = await askRasterImport(name, img);
    if (out) addImported(f.name, out);
    return;
  }
  throw new Error(t("This file type isn't supported. Import DXF, SVG, PDF, AI, PLT/HPGL, CDR, or a picture (PNG, JPEG, HEIC, BMP, GIF, WebP)."));
}

// Imports run one after another: the import dialog shows one file at a time, and a second drop or paste while it
// is open would otherwise replace the first request and leave it unanswered.
let importQueue: Promise<void> = Promise.resolve();
export function importFiles(files: Iterable<File>): Promise<void> {
  const list = [...files];
  importQueue = importQueue.then(() => importNow(list));
  return importQueue;
}

async function importNow(files: File[]): Promise<void> {
  if (sketchSession.value) {
    notify(t("Finish or cancel the sketch before importing."), "warn");
    return;
  }
  for (const f of files) {
    try {
      await importOne(f);
    } catch (e) {
      notify(t("{file}: {message}", { file: f.name, message: t(e instanceof Error ? e.message : String(e)) }), "error");
    }
  }
}

const sel = () => selection.value;
export const clipboard = signal<readonly SceneObject[]>([]);
let pasteCount = 0;

/** Object whose name is being edited in the Objects list. */
export const renaming = signal<string | null>(null);
/** Bumped to bring the Layers tab (with the Objects list) into view. */
export const revealObjects = signal(0);

/** Give a top-level object a new name (one undo step). */
export function renameObject(id: string, name: string): void {
  commit({ ...doc.value, objects: doc.value.objects.map((o) => (o.id === id ? { ...o, name } : o)) });
}

export const actions = {
  undo,
  redo,
  /** Move the selection to a fill layer (closed shapes) or a cut layer, creating the layer if needed. */
  setMode: (mode: LayerMode) => {
    const r = assignMode(doc.value, sel(), mode);
    if (!r) {
      notify(mode === "cut" ? t("The selection is already on a cut layer.") : t("Nothing to fill: select closed shapes that aren't already on a fill layer."));
      return;
    }
    commit(r.doc);
    const created = mode === "cut" ? t("Moved to a new cut layer ({color}); set its speed and power in Layers.", { color: r.color }) : t("Moved to a new fill layer ({color}); set its speed and power in Layers.", { color: r.color });
    notify(r.created ? created : mode === "cut" ? t("Moved to the cut layer {color}.", { color: r.color }) : t("Moved to the fill layer {color}.", { color: r.color }));
  },
  delete: () => commit(removeSelected(doc.value, sel())),
  /** Rename the one selected object in the Objects list (F2, context menu). */
  rename: () => {
    const ids = [...selection.value];
    if (ids.length !== 1 || !doc.value.objects.some((o) => o.id === ids[0])) return;
    revealObjects.value++;
    renaming.value = ids[0]!;
  },
  copy: () => {
    const objects = doc.value.objects.filter((o) => sel().has(o.id));
    if (!objects.length) return;
    clipboard.value = objects;
    pasteCount = 0;
    notify(tp(["Copied {n} object within this workspace.", "Copied {n} objects within this workspace."], objects.length));
  },
  cut: () => {
    if (!sel().size) return;
    actions.copy();
    commit(removeSelected(doc.value, sel()));
  },
  paste: () => {
    if (!clipboard.value.length) return;
    const offset = ++pasteCount * 5;
    const r = pasteObjects(doc.value, clipboard.value, offset, offset);
    commit(r.doc);
    selection.value = r.ids;
  },
  duplicate: () => {
    const r = duplicateSelected(doc.value, sel());
    commit(r.doc);
    selection.value = r.ids;
  },
  /** Mark the selection as scrap (material on the bed, never output), or unmark it when all of it already is. */
  toggleScrap: () => {
    const r = toggleScrap(doc.value, sel());
    if (r.marked === null) {
      notify(t("Select a closed outline (such as a rectangle the size of your scrap) first."), "error");
      return;
    }
    commit(r.doc);
    notify(r.marked ? t("Marked as scrap: it is never cut, and parts can be arranged into it.") : t("Not a scrap any more."));
  },
  group: () => {
    const r = groupSelected(doc.value, sel());
    commit(r.doc);
    selection.value = r.ids;
  },
  ungroup: () => {
    const r = ungroupSelected(doc.value, sel());
    commit(r.doc);
    selection.value = r.ids;
  },
  selectAll: () => (selection.value = new Set(visibleDocument(doc.value).objects.map((o) => o.id))),
  deselect: () => (selection.value = new Set()),
  nudge: (dx: number, dy: number) => commit(transformSelected(doc.value, sel(), translate(dx, dy))),
  rotate: (deg: number) => {
    const b = selBox.value;
    if (b) commit(transformSelected(doc.value, sel(), rotateAbout(boxCenter(b), deg)));
  },
  mirror: (axis: "h" | "v") => commit(mirror(doc.value, sel(), axis)),
  centerOnBed: () => commit(centerOnBed(doc.value, sel(), profile.value)),
  zoomBed: () => fitBed(profile.value),
  /** Zoom to the selection, or to the whole drawing when nothing is selected. */
  zoomSelection: () => {
    const b = selBox.value ?? selectionBox(doc.value, new Set(doc.value.objects.map((o) => o.id)));
    if (b) view.value = fitBox(b);
  },
};

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

export function handleKey(e: KeyboardEvent): void {
  const mod = e.metaKey || e.ctrlKey;
  // Project shortcuts work even while a field has focus.
  if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "e" && !sketchSession.value) {
    e.preventDefault();
    if (doc.value.objects.length) openExport();
    return;
  }
  if (mod && !e.altKey && (e.key.toLowerCase() === "s" || e.key.toLowerCase() === "o")) {
    e.preventDefault();
    if (e.key.toLowerCase() === "o") {
      // Opening replaces the design: leave the read-only Device view first (refused while the machine works).
      if (appMode.value === "device") enterPrepare();
      if (appMode.value === "prepare") void openProject();
    }
    else void (e.shiftKey ? saveProjectAs() : saveProject());
    return;
  }
  if (isJogKey(e)) return; // keyboard jog (keyboardJog.ts)
  if (isTyping(e.target)) return;
  // The Device view is read-only: only the view shortcuts.
  if (appMode.value === "device") {
    const k = e.key.toLowerCase();
    const mod = e.metaKey || e.ctrlKey || e.altKey;
    if (e.key === "?") shortcutsOpen.value = true;
    else if (!mod && k === "b") actions.zoomBed();
    else if (!mod && k === "f") actions.zoomSelection();
    else if (!mod && k === "p") togglePreview();
    else return;
    e.preventDefault();
    return;
  }
  // Sketch mode owns the keyboard (its own undo/redo, tools, delete).
  if (sketchSession.value) {
    if (sketchKey(e)) e.preventDefault();
    else if (e.key === "?") shortcutsOpen.value = true;
    return;
  }
  const k = e.key.toLowerCase();
  const step = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
  let handled = true;
  if (mod && k === "z" && !e.shiftKey) actions.undo();
  else if (mod && ((k === "z" && e.shiftKey) || k === "y")) actions.redo();
  else if (mod && k === "d") actions.duplicate();
  else if (mod && k === "c") actions.copy();
  else if (mod && k === "x") actions.cut();
  else if (mod && k === "v") actions.paste();
  else if (mod && k === "a") actions.selectAll();
  else if (mod && k === "g" && e.shiftKey) actions.ungroup();
  else if (mod && k === "g") actions.group();
  else if (k === "delete" || k === "backspace") actions.delete();
  else if (!mod && k === "f2") actions.rename();
  else if (k === "escape") {
    if (fillTool.value) stopFillTool();
    else actions.deselect();
  } else if (!mod && k === "i") toggleFillTool();
  else if (k === "arrowleft") actions.nudge(-step, 0);
  else if (k === "arrowright") actions.nudge(step, 0);
  else if (k === "arrowup") actions.nudge(0, -step);
  else if (k === "arrowdown") actions.nudge(0, step);
  else if (!mod && k === "f") actions.zoomSelection();
  else if (!mod && k === "b") actions.zoomBed();
  else if (!mod && k === "p") togglePreview();
  else if (e.key === "?") shortcutsOpen.value = true;
  else handled = false;
  if (handled) e.preventDefault();
}
