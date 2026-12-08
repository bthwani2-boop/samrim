/** Admit Gregorian owner timestamps, preserving their original offset and
 * fractional precision. Go time.Time does not support leap-second notation.
 * Validate the local calendar before any offset conversion: Date.parse
 * alone normalizes impossible calendar dates and 24:00.
 */
export function isDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const wall = match?.[1];
  if (!wall || match[0] !== value) return false;
  const instant = Date.parse(wall + "Z");
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 19) === wall;
}

/** Split an admitted owner timestamp without backtracking or losing wire precision. */
export function ownerDateTimeParts(stamp: string): { wholeSecond: string; fraction: string; significantFraction: string } {
  const offset = stamp.endsWith("Z") ? "Z" : stamp.slice(-6);
  const fraction = stamp.charAt(19) === "." ? stamp.slice(20, stamp.length - offset.length) : "";
  let end = fraction.length;
  while (end > 0 && fraction.charCodeAt(end - 1) === 48) end--;
  return { wholeSecond: stamp.slice(0, 19) + offset, fraction, significantFraction: fraction.slice(0, end) };
}

/** Persisted PostgreSQL timestamps have microsecond precision. Historical
 * command receipts may use a wider domain and must not call this predicate.
 * Callers first admit the original timestamp with isDateTime.
 */
export function ownerTimestampFitsStorage(stamp: string | null | undefined): boolean {
  return !stamp || ownerDateTimeParts(stamp).significantFraction.length <= 6;
}

/** Validate and compare persisted owner facts in the database's exact
 * microsecond domain. Offsets compare by instant, not wire spelling. */
export function isStoredOwnerDateTime(value: unknown): value is string {
  return isDateTime(value) && ownerTimestampFitsStorage(value);
}

export function isLaterStoredOwnerDateTime(later: string, earlier: string): boolean {
  if (!isStoredOwnerDateTime(later) || !isStoredOwnerDateTime(earlier)) return false;
  const a = ownerDateTimeParts(later), b = ownerDateTimeParts(earlier);
  const aSecond = Date.parse(a.wholeSecond), bSecond = Date.parse(b.wholeSecond);
  return aSecond > bSecond || (aSecond === bSecond &&
    a.significantFraction.padEnd(6, "0") > b.significantFraction.padEnd(6, "0"));
}
