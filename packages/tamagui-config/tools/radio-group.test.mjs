import assert from "node:assert/strict";
import { test } from "node:test";
import { createRadioGroup } from "../src/radio-group.ts";

function fixture(values, selected, { web = true, disabled = false, canSelect } = {}) {
  const calls = [];
  let focused;
  const radio = createRadioGroup({
    values, selected, web, disabled, ...(canSelect ? { canSelect } : {}),
    onSelect: (...args) => calls.push(args),
  });
  const hosts = values.map(() => ({ focus() { focused = this; } }));
  const options = values.map((value, i) => {
    const props = radio(value);
    props.ref?.(hosts[i]);
    return props;
  });
  function key(props, name) {
    let prevented = false;
    props.onKeyDown?.({ nativeEvent: { key: name }, preventDefault() { prevented = true; } });
    return prevented;
  }
  return { radio, options, hosts, calls, key, focused: () => focused };
}

test("Web has exactly one selected radio and one tab stop", () => {
  const f = fixture(["a", "b", "c"], "b");
  assert.deepEqual(f.options.map(p => p.tabIndex), [-1, 0, -1]);
  assert.deepEqual(f.options.map(p => p["aria-checked"]), [false, true, false]);
  assert.deepEqual(f.options.map(p => p.accessibilityState.checked), [false, true, false]);
  assert.ok(f.options.every(p => p.accessibilityRole === "radio" && !p.disabled));
  f.options[0].onPress();
  assert.deepEqual(f.calls, [["a"]]);
});

test("all Web arrow directions wrap, focus and deliver the owner selection", () => {
  const f = fixture(["a", "b", "c"], "b");
  for (const [from, name, to] of [
    [1, "ArrowRight", 2], [2, "ArrowDown", 0],
    [0, "ArrowLeft", 2], [0, "ArrowUp", 2],
  ]) {
    assert.equal(f.key(f.options[from], name), true);
    assert.equal(f.focused(), f.hosts[to]);
    assert.deepEqual(f.calls.at(-1), [["a", "b", "c"][to], {
      target: f.hosts[to], previous: f.hosts[1],
    }]);
  }
  for (const name of ["Tab", " ", "Enter", "Escape"]) {
    assert.equal(f.key(f.options[1], name), false);
  }
  assert.equal(f.calls.length, 4);
});

test("unanswered and absent selections have a first tab stop without a checked option", () => {
  for (const selected of [null, "absent"]) {
    const f = fixture(["a", "b"], selected);
    assert.deepEqual(f.options.map(p => p.tabIndex), [0, -1]);
    assert.ok(f.options.every(p => !p["aria-checked"] && !p.accessibilityState.checked));
    f.key(f.options[0], "ArrowRight");
    assert.deepEqual(f.calls, [["b", { target: f.hosts[1], previous: undefined }]]);
  }
});

test("unknown, empty and singleton options cannot invent a selection", () => {
  for (const values of [[], ["a", "b"]]) {
    const f = fixture(values, null);
    const absent = f.radio("absent");
    assert.equal(absent.tabIndex, -1);
    assert.equal(absent["aria-checked"], false);
    absent.onPress();
    f.key(absent, "ArrowRight");
    assert.deepEqual(f.calls, []);
  }
  const single = fixture(["only"], "only");
  single.key(single.options[0], "ArrowRight");
  assert.deepEqual(single.calls, []);
});

test("undefined and boolean values retain distinct identities", () => {
  const f = fixture([undefined, "active"], undefined);
  assert.deepEqual(f.options.map(p => p["aria-checked"]), [true, false]);
  f.key(f.options[1], "ArrowRight");
  assert.equal(f.calls[0][0], undefined);
  const flags = fixture([true, false], false);
  assert.deepEqual(flags.options.map(p => p["aria-checked"]), [false, true]);
  flags.options[0].onPress();
  assert.deepEqual(flags.calls, [[true]]);
});

test("disabled, revoked and detached hosts cannot dispatch", () => {
  let allowed = true;
  const f = fixture(["a", "b"], "a", { canSelect: () => allowed });
  f.options[1].ref(null);
  f.key(f.options[0], "ArrowRight");
  f.key(f.options[1], "ArrowLeft");
  assert.deepEqual(f.calls, []);
  f.options[1].ref(f.hosts[1]);
  allowed = false;
  f.key(f.options[0], "ArrowRight");
  f.options[1].onPress();
  assert.deepEqual(f.calls, []);
  allowed = true;
  f.key(f.options[0], "ArrowRight");
  assert.equal(f.calls.length, 1);
  const disabled = fixture(["a", "b"], "a", { disabled: true });
  assert.deepEqual(disabled.options.map(p => p.tabIndex), [-1, -1]);
  assert.ok(disabled.options.every(p => p.disabled && p.accessibilityState.disabled));
  disabled.key(disabled.options[0], "ArrowRight");
  disabled.options[1].onPress();
  assert.deepEqual(disabled.calls, []);
});

test("native retains checked and disabled semantics without Web handlers", () => {
  const f = fixture([true, false], false, { web: false });
  assert.deepEqual(f.options.map(p => p.accessibilityState.checked), [false, true]);
  assert.ok(f.options.every(p =>
    p.accessibilityRole === "radio" && !("tabIndex" in p) && !("onKeyDown" in p) && !("ref" in p)
  ));
  f.options[0].onPress();
  assert.deepEqual(f.calls, [[true]]);
  const disabled = fixture([true, false], false, { web: false, disabled: true });
  disabled.options[0].onPress();
  assert.deepEqual(disabled.calls, []);
});

test("rendered groups retain independent host and selection state", () => {
  const first = fixture(["a", "b"], "a");
  const second = fixture(["a", "b"], "b");
  first.key(first.options[0], "ArrowRight");
  assert.equal(first.focused(), first.hosts[1]);
  assert.equal(second.focused(), undefined);
  assert.deepEqual(second.calls, []);
});
