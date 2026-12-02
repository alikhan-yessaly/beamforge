// BeamForge was called ruida-web, and its saved settings, document and machines used "ruida-web.*" names in
// localStorage. This copies each one to its "beamforge.*" name the first time a new build runs. The old entries
// are left in place, so an older build (or a rollback) still finds its data. Both entry scripts import this module
// first, so it runs before any other module reads storage at load time. It must import nothing.

export const OLD_PREFIX = "ruida-web.";
export const NEW_PREFIX = "beamforge.";

/** Copy every OLD_PREFIX key that has no NEW_PREFIX twin yet. Returns how many were copied. */
export function migrateStorageKeys(s: Storage): number {
  const old: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(OLD_PREFIX)) old.push(k);
  }
  let copied = 0;
  for (const k of old) {
    const to = NEW_PREFIX + k.slice(OLD_PREFIX.length);
    const v = s.getItem(k);
    if (v === null || s.getItem(to) !== null) continue;
    try {
      s.setItem(to, v);
      copied++;
    } catch {
      /* quota: the app falls back to defaults for that entry */
    }
  }
  return copied;
}

try {
  if (typeof localStorage !== "undefined") migrateStorageKeys(localStorage);
} catch {
  /* storage unavailable (private mode): nothing to migrate */
}
