import { describe, expect, it } from "vitest";
import { migrateStorageKeys } from "../src/storageMigration";

/** A Storage backed by a Map, with an optional quota in entries. */
function fakeStorage(init: Record<string, string>, maxEntries = Infinity): Storage {
  const m = new Map(Object.entries(init));
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      if (!m.has(k) && m.size >= maxEntries) throw new Error("QuotaExceededError");
      m.set(k, String(v));
    },
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

describe("migrateStorageKeys", () => {
  it("copies ruida-web.* entries to beamforge.* and keeps the old ones", () => {
    const s = fakeStorage({ "ruida-web.doc.v1": '{"a":1}', "ruida-web.lang": "kk", "other.key": "x" });
    expect(migrateStorageKeys(s)).toBe(2);
    expect(s.getItem("beamforge.doc.v1")).toBe('{"a":1}');
    expect(s.getItem("beamforge.lang")).toBe("kk");
    expect(s.getItem("ruida-web.doc.v1")).toBe('{"a":1}');
    expect(s.getItem("beamforge.key")).toBeNull();
  });

  it("never overwrites data the new build already saved, and is a no-op the second time", () => {
    const s = fakeStorage({ "ruida-web.lang": "kk", "beamforge.lang": "ru" });
    expect(migrateStorageKeys(s)).toBe(0);
    expect(s.getItem("beamforge.lang")).toBe("ru");
    const t = fakeStorage({ "ruida-web.prefs.v1": "{}" });
    expect(migrateStorageKeys(t)).toBe(1);
    expect(migrateStorageKeys(t)).toBe(0);
  });

  it("keeps going when the quota is full", () => {
    const s = fakeStorage({ "ruida-web.a": "1", "ruida-web.b": "2" }, 3);
    expect(migrateStorageKeys(s)).toBe(1);
  });
});
