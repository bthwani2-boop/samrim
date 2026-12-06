import { captureJsonArray } from "@bthwani/http-json";
import { isPublicId } from "./wire-values.ts";

const catalogPageLimit = 20;

/** Match the DSH catalog owner's bounded Unicode scalar text. */
export function catalogText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && [...value].length <= maximum &&
    !/^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}]/u.test(value);
}

/** Strict ascending keyset; only a full page can supply a continuation. */
export function catalogPageItems<T extends { id: string }>(
  page: Record<string, unknown>, after: string, parse: (value: unknown) => T | undefined,
): { items: T[]; nextCursor?: string } | undefined {
  const raw = captureJsonArray(page.items, catalogPageLimit);
  if (!raw) return;
  const items: T[] = [];
  let previous = after;
  for (const value of raw) {
    const item = parse(value);
    if (!item || !isPublicId(item.id) || item.id <= previous) return;
    items.push(item);
    previous = item.id;
  }
  if (!Object.hasOwn(page, "nextCursor")) return { items };
  if (items.length !== catalogPageLimit || page.nextCursor !== previous) return;
  return { items, nextCursor: previous };
}
