// Arranging the selection on the bed: distribute with a set gap, a linear/grid pattern of copies, and automatic
// packing (src/scene/arrange.ts). Settings are remembered in prefs.arrange.
import { msg, t, tp } from "../i18n";
import { AlignHorizontalSpaceAround, AlignHorizontalSpaceBetween, AlignVerticalSpaceAround, AlignVerticalSpaceBetween, Grid3x3, LayoutDashboard, SquareDashed } from "lucide-preact";
import { type ArrangePlace, MAX_PATTERN_COPIES, autoArrange, distribute, linearArray } from "../scene/arrange";
import { commit, doc, notify, prefs, profile, selection } from "../scene/store";
import { canBeScrap } from "../job/layers";
import { actions } from "./actions";
import { type Units, fromUnits, toUnits, unitDecimals } from "../scene/units";
import { IconButton } from "../ui/icons";
import { More } from "../ui/More";
import { NumberInput } from "../ui/NumberInput";

export interface ArrangePrefs {
  gap: number;
  cols: number;
  rows: number;
  gapX: number;
  gapY: number;
  nestGap: number;
  rotate: boolean;
  /** Where auto arrange puts the parts. */
  place: ArrangePlace;
}
export const DEFAULT_ARRANGE: ArrangePrefs = { gap: 2, cols: 3, rows: 1, gapX: 2, gapY: 2, nestGap: 2, rotate: false, place: "corner" };

const PLACES: ArrangePlace[] = ["corner", "here", "scraps"];
const PLACE_LABEL: Record<ArrangePlace, string> = {
  corner: msg("Compact, at the home corner"),
  here: msg("Compact, where they are now"),
  scraps: msg("Into scraps"),
};
const PLACE_HINT: Record<ArrangePlace, string> = {
  corner: msg("Packs a compact block starting at the home corner. Undo puts everything back."),
  here: msg("Packs a compact block centred where the selection is now. Undo puts everything back."),
  scraps: msg("Fills the scraps (selected ones, else all) from their home-side corner, around parts already there. Undo puts everything back."),
};

/** Stored settings (older ones may still carry the removed area fields: ignored). */
const arrangePrefs = (): ArrangePrefs => {
  const s = (prefs.value.arrange ?? {}) as Partial<ArrangePrefs>;
  const pick = <K extends keyof ArrangePrefs>(k: K): ArrangePrefs[K] => (s[k] === undefined ? DEFAULT_ARRANGE[k] : (s[k] as ArrangePrefs[K]));
  return {
    gap: pick("gap"), cols: pick("cols"), rows: pick("rows"), gapX: pick("gapX"), gapY: pick("gapY"), nestGap: pick("nestGap"), rotate: pick("rotate"),
    place: PLACES.includes(s.place as ArrangePlace) ? (s.place as ArrangePlace) : "corner",
  };
};
const setArrange = (patch: Partial<ArrangePrefs>) => (prefs.value = { ...prefs.value, arrange: { ...arrangePrefs(), ...patch } });

/** A compact length box: shows the chosen units, stores mm. */
function Len(props: { label: string; mm: number; min?: number; onCommit: (mm: number) => void }) {
  const u: Units = prefs.value.units ?? "mm";
  return (
    <label class="ws-num ws-num-sm" title={props.label}>
      <span>{props.label}</span>
      <NumberInput
        value={toUnits(props.mm, u)}
        maxDecimals={unitDecimals(u)}
        label={`${props.label} (${u})`}
        min={props.min === undefined ? undefined : toUnits(props.min, u)}
        onCommit={(v) => props.onCommit(fromUnits(v, u))}
        onInvalid={(m) => notify(m, "error")}
      />
      <em>{u}</em>
    </label>
  );
}

function Count(props: { label: string; value: number; onCommit: (n: number) => void }) {
  return (
    <label class="ws-num ws-num-sm" title={props.label}>
      <span>{props.label}</span>
      <NumberInput value={props.value} label={props.label} step={1} min={1} max={100} onCommit={(v) => props.onCommit(Math.round(v))} onInvalid={(m) => notify(m, "error")} />
    </label>
  );
}

/** Distribute buttons, for the Align section: a set gap along x or y, or even spacing. */
export function DistributeRow() {
  const a = arrangePrefs();
  const ids = selection.value;
  const few = ids.size < 2;
  const run = (axis: "x" | "y", gap: number | null) => commit(distribute(doc.value, ids, axis, gap));
  return (
    <div class="ws-row ws-distribute">
      <Len label={t("Gap")} mm={a.gap} onCommit={(gap) => setArrange({ gap })} />
      <IconButton icon={AlignHorizontalSpaceAround} label={t("Distribute left to right with this gap")} disabled={few} onClick={() => run("x", a.gap)} />
      <IconButton icon={AlignVerticalSpaceAround} label={t("Distribute top to bottom with this gap")} disabled={few} onClick={() => run("y", a.gap)} />
      <span class="ws-sep" />
      <IconButton icon={AlignHorizontalSpaceBetween} label={t("Space evenly left to right (the outer two stay)")} disabled={ids.size < 3} onClick={() => run("x", null)} />
      <IconButton icon={AlignVerticalSpaceBetween} label={t("Space evenly top to bottom (the outer two stay)")} disabled={ids.size < 3} onClick={() => run("y", null)} />
    </div>
  );
}

/** Linear / grid pattern of the selection on the bed, and automatic arrangement. */
export function ArrangeSections() {
  const a = arrangePrefs();
  const ids = selection.value;
  const none = ids.size === 0;
  const total = a.cols * a.rows;
  const makePattern = () => {
    const r = linearArray(doc.value, ids, a.cols, a.rows, a.gapX, a.gapY);
    if ("error" in r) return notify(r.error === "count" ? t("Too many copies: at most {n}.", { n: MAX_PATTERN_COPIES }) : t("Select something first."), "error");
    commit(r.doc);
    selection.value = r.ids;
  };
  const arrange = () => {
    const r = autoArrange(doc.value, ids, profile.value, { gap: a.nestGap, rotate: a.rotate, place: a.place });
    if (r.noParts) return notify(t("Select the parts to arrange (not only scraps)."), "error");
    if (r.noScraps) return notify(t("No scraps yet. Draw or select a rectangle the size of your scrap and click Mark as scrap."), "error");
    commit(r.doc);
    if (r.left)
      notify(
        a.place === "scraps"
          ? tp(["{n} object didn't fit in the scraps and stayed where it was.", "{n} objects didn't fit in the scraps and stayed where they were."], r.left)
          : tp(["{n} object didn't fit on the bed and stayed where it was.", "{n} objects didn't fit on the bed and stayed where they were."], r.left),
        "warn",
      );
  };
  const selected = doc.value.objects.filter((o) => ids.has(o.id));
  const canMark = selected.some((o) => o.scrap || canBeScrap(o));
  const allScrap = selected.length > 0 && selected.every((o) => o.scrap);
  return (
    <>
      <More id="linearPattern" summary={t("Linear pattern")}>
        <div class="ws-row ws-arrange">
          <Count label={t("Columns")} value={a.cols} onCommit={(cols) => setArrange({ cols })} />
          <Count label={t("Rows")} value={a.rows} onCommit={(rows) => setArrange({ rows })} />
          <Len label={t("Gap X")} mm={a.gapX} onCommit={(gapX) => setArrange({ gapX })} />
          <Len label={t("Gap Y")} mm={a.gapY} onCommit={(gapY) => setArrange({ gapY })} />
        </div>
        <div class="ws-row">
          <button type="button" class="ws-arrange-btn" disabled={none || total < 2} onClick={makePattern} title={t("Copies of the selection in a grid, gaps measured between their boxes")}>
            <Grid3x3 size={14} strokeWidth={1.75} aria-hidden="true" /> {tp(["Make {n} copy", "Make {n} copies"], Math.max(0, total - 1))}
          </button>
        </div>
      </More>
      <More id="autoArrange" summary={t("Auto arrange on the bed")}>
        <div class="ws-row ws-arrange">
          <Len label={t("Min gap")} mm={a.nestGap} min={0} onCommit={(nestGap) => setArrange({ nestGap })} />
          <label class="ws-check" title={t("Turn each object to its tightest box, and a further 90° where that packs better")}>
            <input type="checkbox" checked={a.rotate} onChange={(e) => setArrange({ rotate: e.currentTarget.checked })} /> {t("Rotate for best fit")}
          </label>
        </div>
        <label class="ws-num ws-num-sm">
          <span>{t("Place:")}</span>
          <select value={a.place} onChange={(e) => setArrange({ place: e.currentTarget.value as ArrangePlace })}>
            {PLACES.map((p) => (
              <option key={p} value={p}>{t(PLACE_LABEL[p])}</option>
            ))}
          </select>
        </label>
        <div class="ws-row">
          <button type="button" class="ws-arrange-btn" disabled={!canMark} onClick={actions.toggleScrap} title={t("A scrap is a closed outline for a piece of material on the bed. It is never cut or exported; parts can be arranged into it.")}>
            <SquareDashed size={14} strokeWidth={1.75} aria-hidden="true" /> {allScrap ? t("Unmark scrap") : t("Mark as scrap")}
          </button>
        </div>
        <div class="ws-row">
          <button type="button" class="ws-arrange-btn" disabled={none} onClick={arrange} title={t("Place the selection as chosen, keeping the gap between boxes and from the edges")}>
            <LayoutDashboard size={14} strokeWidth={1.75} aria-hidden="true" /> {t("Arrange selection")}
          </button>
        </div>
        <p class="ws-hint">{t(PLACE_HINT[a.place])}</p>
      </More>
    </>
  );
}
