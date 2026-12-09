import type { ComponentRef } from "react";
import type { Pressable } from "react-native";

type Value = string | boolean | undefined;
type RadioHost = ComponentRef<typeof Pressable>;
type RadioKeyEvent = { nativeEvent: { key: string }; preventDefault(): void };
type HostBinding = { host: RadioHost | null; revision: number };
type MountedOption<T extends Value> = { value: T; binding: HostBinding; host: RadioHost; revision: number };
export type RadioKeyboardSelection = Readonly<{ target: RadioHost }>;

// The group admits one immutable ordered set of option identities. A malformed
// set has no selection, tab stop, focus recovery or dispatch authority.
export function createRadioGroup<T extends Value>({ values, selected, disabled = false, web, onSelect, canSelect = () => true }: Readonly<{
  values: readonly T[];
  selected: NoInfer<T> | null;
  disabled?: boolean;
  web: boolean;
  onSelect: (value: NoInfer<T>, keyboard?: RadioKeyboardSelection) => void;
  canSelect?: () => boolean;
}>) {
  const order = [...values];
  const indices = new Map(order.map((value, index) => [value, index] as const));
  const valid = indices.size === order.length &&
    order.every(value => value === undefined || typeof value === "boolean" || typeof value === "string");
  const groupDisabled = disabled || !valid;
  const indexOf = (value: T) => valid ? (indices.get(value) ?? -1) : -1;
  const selectedIndex = selected === null ? -1 : indexOf(selected);
  const checked = (index: number) => index >= 0 && index === selectedIndex;
  const tabStop = selectedIndex < 0 ? 0 : selectedIndex;
  const bindings = new Map<T, HostBinding>();

  function label(value: T, text: string): string {
    return `${checked(indexOf(value)) ? "◉" : "○"} ${text}`;
  }

  function capture(value: T, binding = bindings.get(value)): MountedOption<T> | null {
    if (groupDisabled || !binding?.host || bindings.get(value) !== binding) return null;
    return { value, binding, host: binding.host, revision: binding.revision };
  }

  function current(option: MountedOption<T>) {
    const { value, binding, host, revision } = option;
    return bindings.get(value) === binding && binding.host === host && binding.revision === revision;
  }

  // Owner admission may synchronously retire or replace either host. The
  // original mounted identities must survive the entire admission callback.
  function admit(...options: MountedOption<T>[]) {
    return options.every(current) && canSelect() && options.every(current);
  }

  function focused(host: RadioHost) {
    const document = host.ownerDocument;
    return !!document && "activeElement" in document && document.activeElement === host;
  }

  function sameDocument(a: RadioHost, b: RadioHost) {
    return !!a.ownerDocument && a.ownerDocument === b.ownerDocument;
  }

  function restoreFocus(target: RadioHost) {
    if (!web || groupDisabled) return;
    const entry = [...bindings].find(([, binding]) => binding.host === target);
    const source = entry && capture(entry[0], entry[1]);
    const destination = capture(order[tabStop] as T);
    if (source && destination && admit(source, destination) && focused(target) &&
        sameDocument(target, destination.host)) destination.host.focus();
  }

  function option(value: T) {
    const index = indexOf(value);
    const selectedOption = checked(index);
    const optionDisabled = groupDisabled || index < 0;
    const binding: HostBinding = { host: null, revision: 0 };

    function attach(host: RadioHost | null) {
      const previous = bindings.get(value);
      if (binding.host !== host || (host !== null && previous !== binding)) binding.revision++;
      binding.host = host;
      if (host && index >= 0) {
        if (previous && previous !== binding) previous.revision++;
        bindings.set(value, binding);
      } else if (previous === binding) bindings.delete(value);
    }

    const webProps = web ? {
      tabIndex: (!optionDisabled && index === tabStop ? 0 : -1) as 0 | -1,
      onKeyDown(event: RadioKeyEvent) {
        const { key } = event.nativeEvent;
        const step = key === "ArrowRight" || key === "ArrowDown" ? 1 :
          key === "ArrowLeft" || key === "ArrowUp" ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        if (optionDisabled || order.length < 2) return;
        const source = capture(value, binding);
        const destination = capture(order[(index + step + order.length) % order.length] as T);
        if (!source || !destination || !admit(source, destination) || !focused(source.host) ||
            !sameDocument(source.host, destination.host)) return;
        destination.host.focus();
        // A focus call is not a focus receipt: hidden, inert or redirected
        // elements may stay mounted while the browser refuses the transition.
        if (admit(source, destination) && focused(destination.host) &&
            sameDocument(source.host, destination.host)) {
          onSelect(destination.value, { target: destination.host });
        }
      },
    } : {};
    return {
      accessibilityRole: "radio" as const, "aria-checked": selectedOption,
      accessibilityState: { checked: selectedOption, disabled: optionDisabled },
      disabled: optionDisabled, ref: attach,
      onPress: () => {
        const source = capture(value, binding);
        if (source && admit(source)) return onSelect(value);
      },
      ...webProps,
    };
  }

  return Object.assign(option, { label, restoreFocus });
}
