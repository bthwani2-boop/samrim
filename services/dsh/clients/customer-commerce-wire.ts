/** Capture bounded commerce wire fields once, without invoking accessors or
 * iterators. Domain-specific exact keys and values remain with their owner. */
export function commerceRecord(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value);
    const record: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(fields)) {
      if (typeof key !== "string") return undefined;
      const field = fields[key];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
      record[key] = field.value;
    }
    return record;
  } catch { return undefined; }
}

export function commerceList(value: unknown, limit: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(fields).length !== length + 1) return undefined;
    const items: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const field = fields[String(index)];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
      items.push(field.value);
    }
    return items;
  } catch { return undefined; }
}
