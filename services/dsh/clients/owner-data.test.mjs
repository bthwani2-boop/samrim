import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerList, ownerRecord } from "./owner-data.ts";

test("canonical JSON capture rejects non-data and admits required and optional own fields", () => {
  let invoked = 0;
  const plain = { id: "x", optional: null };
  assert.deepEqual({ ...ownerRecord(plain, ["id"], ["optional"]) }, plain);
  assert.deepEqual({ ...ownerRecord(Object.assign(Object.create(null), { id: "x" }), ["id"]) }, { id: "x" });
  for (const value of [null, [], {}, { id: "x", extra: true },
    Object.assign(Object.create({ toJSON() { invoked++; return plain; } }), plain),
    { get id() { invoked++; return "x"; } },
    Object.defineProperty({ id: "x" }, "optional", { value: 1 }),
    { id: "x", [Symbol("other")]: true },
    new Proxy(plain, { ownKeys() { throw Error("unavailable"); } }),
  ]) assert.equal(ownerRecord(value, ["id"], ["optional"]), undefined);
  assert.equal(invoked, 0);
});

test("canonical array capture rejects inconsistent descriptors and never evaluates getters", () => {
  let invoked = 0;
  assert.deepEqual(ownerList([1, 2], 2), [1, 2]);
  assert.deepEqual(ownerList([], 0), []);
  const target = [1, 2]; target.length = 3;
  let reads = 0;
  const unstable = new Proxy(target, {
    getOwnPropertyDescriptor(value, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      return key === "length" && ++reads === 1 ? { ...descriptor, value: 2 } : descriptor;
    },
  });
  const sparse = [1];
  sparse[2] = 3;
  assert.equal(Object.hasOwn(sparse, 1), false);
  for (const value of [unstable, sparse, Object.setPrototypeOf([1, 2], Object.create(Array.prototype)),
    Object.defineProperty([1, 2], "0", { get() { invoked++; return 1; }, enumerable: true }),
    Object.assign([1, 2], { extra: 3 }), [1, 2, 3],
  ]) assert.equal(ownerList(value, 2), undefined);
  assert.equal(invoked, 0);
});
