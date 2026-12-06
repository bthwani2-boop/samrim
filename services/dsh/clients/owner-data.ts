/** Capture plain owner wire fields once, without invoking accessors or
 * iterators. Domain-specific exact keys and values remain with their owner. */
export function ownerRecord(value: unknown, required?: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const record: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(fields)) {
      if (typeof key !== "string" || (required !== undefined && !required.includes(key) && !optional.includes(key))) return undefined;
      const field = fields[key];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
      record[key] = field.value;
    }
    if (required !== undefined && !required.every(key => Object.hasOwn(record, key))) return undefined;
    return record;
  } catch { return undefined; }
}

export function ownerList(value: unknown, limit: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    if (!Object.hasOwn(fields, "length") || fields.length?.value !== length || Reflect.ownKeys(fields).length !== length + 1) return undefined;
    const items: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const field = fields[String(index)];
      if (!Object.hasOwn(fields, String(index)) || !field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
      items.push(field.value);
    }
    return items;
  } catch { return undefined; }
}

export function exactOwnerKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
