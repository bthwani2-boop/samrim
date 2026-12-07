import assert from "node:assert/strict";
import { test } from "node:test";
import { createRadioGroup } from "./radio-group.ts";

function fixture(values, selected, { web = true, disabled = false, canSelect } = {}) {
  const calls = [];
  const document = { activeElement: null };
  const radio = createRadioGroup({
    values, selected, web, disabled, ...(canSelect ? { canSelect } : {}),
    onSelect: (...args) => calls.push(args),
  });
  const hosts = values.map(() => ({ ownerDocument: document, focus() { document.activeElement = this; } }));
  const options = values.map((value, i) => {
    const props = radio(value);
    props.ref?.(hosts[i]);
    return props;
  });
  function key(props, name) {
    let prevented = false;
    const index = options.indexOf(props);
    if (index >= 0 && !props.disabled) hosts[index].focus();
    props.onKeyDown?.({ nativeEvent: { key: name }, preventDefault() { prevented = true; } });
    return prevented;
  }
  return { radio, options, hosts, calls, key, focused: () => document.activeElement ?? undefined };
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

test("visible choice marks express the same selected state as the accessible receipt on both platforms", () => {
  for (const web of [true, false]) {
    for (const selected of ["a", "b", null]) {
      const f = fixture(["a", "b"], selected, { web });
      for (const [index, value] of ["a", "b"].entries()) {
        const checked = f.options[index]["aria-checked"];
        assert.equal(f.radio.label(value, "خيار"), checked ? "◉ خيار" : "○ خيار");
      }
    }
    const flags = fixture([undefined, false, true], undefined, { web, disabled: true });
    assert.equal(flags.radio.label(undefined, "الكل"), "◉ الكل");
    assert.equal(flags.radio.label(false, "لا"), "○ لا");
    assert.equal(flags.radio.label("absent", "غير موجود"), "○ غير موجود");
  }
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
      target: f.hosts[to],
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
    assert.deepEqual(f.calls, [["b", { target: f.hosts[1] }]]);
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
    p.accessibilityRole === "radio" && !("tabIndex" in p) && !("onKeyDown" in p)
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

test("failure recovery uses the current rendered selection and never the previous render", () => {
  const values = ["system", "light", "dark"];
  const doc = { activeElement: null };
  const hosts = values.map(() => ({ ownerDocument: doc, focus() { doc.activeElement = this; } }));
  const intents = [];
  function render(selected, disabled = false, canSelect = () => true, web = true) {
    const radio = createRadioGroup({ values, selected, disabled, canSelect, web,
      onSelect: (_, keyboard) => intents.push(keyboard) });
    const options = values.map((value, i) => {
      const props = radio(value);
      props.ref?.(hosts[i]);
      return props;
    });
    return { radio, options };
  }
  const initial = render("system");
  hosts[0].focus();
  initial.options[0].onKeyDown({ nativeEvent: { key: "ArrowDown" }, preventDefault() {} });
  const target = intents[0].target;
  assert.equal(doc.activeElement, hosts[1]);
  for (const option of initial.options) option.ref(null);
  const recovered = render("dark");
  recovered.radio.restoreFocus(target);
  assert.equal(doc.activeElement, hosts[2]);

  // External focus, detached targets, disabled/revoked and native groups must not steal focus.
  const outside = {};
  doc.activeElement = outside;
  recovered.radio.restoreFocus(target);
  assert.equal(doc.activeElement, outside);
  doc.activeElement = target;
  recovered.options[1].ref(null);
  recovered.radio.restoreFocus(target);
  assert.equal(doc.activeElement, target);
  for (const group of [render("dark", true), render("dark", false, () => false), render("dark", false, () => true, false)]) {
    group.radio.restoreFocus(target);
    assert.equal(doc.activeElement, target);
  }
  const missing = render("dark");
  missing.options[2].ref(null);
  missing.radio.restoreFocus(target);
  assert.equal(doc.activeElement, target);
  const unanswered = render(null);
  unanswered.radio.restoreFocus(target);
  assert.equal(doc.activeElement, hosts[0]);
  const noDocument = { focus() { throw new Error("unexpected focus"); } };
  recovered.options[1].ref(noDocument);
  recovered.radio.restoreFocus(noDocument);
  recovered.options[1].ref({ ownerDocument: {}, focus() { throw new Error("unexpected focus"); } });
  recovered.radio.restoreFocus({ ownerDocument: {} });
});


test("detached or replaced option callbacks cannot submit on either platform", () => {
  for (const web of [true, false]) {
    const f = fixture(["a", "b"], "a", { web });
    const previous = f.options[1];
    const next = f.radio("b");
    next.ref(f.hosts[1]);
    previous.onPress();
    previous.ref(null);
    previous.onPress();
    next.onPress();
    next.ref(null);
    next.onPress();
    assert.deepEqual(f.calls, [["b"]]);
  }
});

test("keyboard selection rechecks source, destination and owner after focus", () => {
  for (const invalidate of ["source", "destination", "owner", "replacement"]) {
    let allowed = true;
    const f = fixture(["a", "b"], "a", { canSelect: () => allowed });
    const document = f.hosts[0].ownerDocument;
    const target = { ownerDocument: document, focus() {
      document.activeElement = this;
      if (invalidate === "source") f.options[0].ref(null);
      if (invalidate === "destination") f.options[1].ref(null);
      if (invalidate === "owner") allowed = false;
      if (invalidate === "replacement") f.radio("b").ref(f.hosts[1]);
    } };
    f.options[1].ref(target);
    assert.equal(f.key(f.options[0], "ArrowRight"), true);
    assert.deepEqual(f.calls, []);
  }
});


test("ambiguous option identities disable the complete group on Web and Native", () => {
  for (const web of [true, false]) {
    for (const values of [["x", "x"], ["x", "y", "x"], [undefined, false, undefined], [true, false, true]]) {
      for (const selected of [values[0], values[1], null]) {
        const f = fixture(values, selected, { web });
        for (const [index, option] of f.options.entries()) {
          assert.equal(option["aria-checked"], false);
          assert.deepEqual(option.accessibilityState, { checked: false, disabled: true });
          assert.equal(option.disabled, true);
          assert.equal(f.radio.label(values[index], "choice"), "○ choice");
          if (web) assert.equal(option.tabIndex, -1);
          option.onPress();
          f.key(option, "ArrowRight");
          f.key(option, "ArrowLeft");
          f.radio.restoreFocus(f.hosts[index]);
        }
        assert.deepEqual(f.calls, []);
        assert.equal(f.focused(), undefined);
      }
    }
  }
});

test("undeclared options cannot expose an enabled native or Web radio", () => {
  for (const web of [true, false]) {
    const f = fixture(["a", "b"], "b", { web });
    const foreign = f.radio("absent");
    foreign.ref({ focus() { throw new Error("foreign host focused"); } });
    assert.equal(foreign.disabled, true);
    assert.deepEqual(foreign.accessibilityState, { checked: false, disabled: true });
    if (web) assert.equal(foreign.tabIndex, -1);
    foreign.onPress();
    f.key(foreign, "ArrowRight");
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.options.map(p => p["aria-checked"]), [false, true]);
    f.options[0].onPress();
    assert.deepEqual(f.calls, [["a"]]);
  }
});

test("keyboard dispatch requires actual destination focus, not merely a mounted binding", () => {
  for (const outcome of ["focused", "unchanged", "redirected", "missing-document"]) {
    const document = { activeElement: null };
    const source = { ownerDocument: document, focus() { document.activeElement = this; } };
    const outside = {};
    const destination = {
      ownerDocument: outcome === "missing-document" ? undefined : document,
      focus() {
        if (outcome === "focused") document.activeElement = this;
        if (outcome === "redirected") document.activeElement = outside;
      },
    };
    const calls = [];
    const radio = createRadioGroup({ values: ["a", "b"], selected: "a", web: true,
      onSelect: (...args) => calls.push(args) });
    const first = radio("a"), second = radio("b");
    first.ref(source);
    second.ref(destination);
    source.focus();
    first.onKeyDown({ nativeEvent: { key: "ArrowRight" }, preventDefault() {} });
    assert.deepEqual(calls, outcome === "focused" ? [["b", { target: destination }]] : [], outcome);
  }
});

test("owner admission cannot dispatch through a binding retired during its callback", () => {
  for (const web of [true, false]) {
    for (const outcome of ["detach", "replace", "reattach", "same-host-rebind"]) {
      const calls = [];
      let option, radio;
      const host = { focus() {} }, successor = { focus() {} };
      radio = createRadioGroup({ values: ["a"], selected: "a", web,
        canSelect() {
          if (outcome === "detach") option.ref(null);
          if (outcome === "replace") radio("a").ref(successor);
          if (outcome === "reattach") option.ref(successor);
          if (outcome === "same-host-rebind") { option.ref(null); option.ref(host); }
          return true;
        },
        onSelect: value => calls.push(value),
      });
      option = radio("a");
      option.ref(host);
      option.onPress();
      assert.deepEqual(calls, [], outcome);
    }
  }
});

test("keyboard selection refuses a different document, missing source focus and rebound destination", () => {
  for (const mode of ["foreign-document", "source-unfocused", "rebound", "replaced-and-restored"]) {
    const calls = [];
    const document = { activeElement: null };
    const source = { ownerDocument: document, focus() { document.activeElement = this; } };
    let next, radio;
    const destination = {
      ownerDocument: mode === "foreign-document" ? { activeElement: null } : document,
      focus() {
        document.activeElement = this;
        if (mode === "rebound") { next.ref(null); next.ref(this); }
        if (mode === "replaced-and-restored") {
          radio("b").ref(this);
          next.ref(this);
        }
      },
    };
    radio = createRadioGroup({ values: ["a", "b"], selected: "a", web: true, onSelect: v => calls.push(v) });
    const first = radio("a");
    next = radio("b");
    first.ref(source);
    next.ref(destination);
    if (mode !== "source-unfocused") source.focus();
    first.onKeyDown({ nativeEvent: { key: "ArrowRight" }, preventDefault() {} });
    assert.deepEqual(calls, [], mode);
  }
});
