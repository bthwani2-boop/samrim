import type { ComponentRef } from "react";
import type { Pressable } from "react-native";

type Value = string | boolean | undefined;
type RadioHost = ComponentRef<typeof Pressable>;
type RadioKeyEvent = { nativeEvent: { key: string }; preventDefault(): void };
type HostBinding = { host: RadioHost | null };
export type RadioKeyboardSelection = Readonly<{ target: RadioHost }>;

// The group admits one immutable ordered set of option identities. A malformed
// set has no selection, tab stop, focus recovery or dispatch authority. Never
// deduplicate it silently: the consumer might still render the ambiguous rows.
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
  const allowed = () => !groupDisabled && canSelect();
  const isCurrent = (value: T, binding: HostBinding) =>
    binding.host !== null && bindings.get(value) === binding;

  function restoreFocus(target: RadioHost) {
    if (!web || !allowed() || ![...bindings.values()].some(binding => binding.host === target)) return;
    const document = target.ownerDocument;
    if (!document || !("activeElement" in document) || document.activeElement !== target) return;
    bindings.get(order[tabStop] as T)?.host?.focus();
  }

  function option(value: T) {
    const index = indexOf(value);
    const selectedOption = checked(index);
    const optionDisabled = groupDisabled || index < 0;
    const binding: HostBinding = { host: null };

    function attach(host: RadioHost | null) {
      binding.host = host;
      if (host && index >= 0) bindings.set(value, binding);
      else if (bindings.get(value) === binding) bindings.delete(value);
    }

    function admitted() {
      return !optionDisabled && isCurrent(value, binding) && allowed();
    }

    const webProps = web ? {
      tabIndex: (!optionDisabled && index === tabStop ? 0 : -1) as 0 | -1,
      onKeyDown(event: RadioKeyEvent) {
        const { key } = event.nativeEvent;
        const step = key === "ArrowRight" || key === "ArrowDown" ? 1 :
          key === "ArrowLeft" || key === "ArrowUp" ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        if (!admitted() || order.length < 2) return;
        const next = order[(index + step + order.length) % order.length] as T;
        const destination = bindings.get(next);
        const target = destination?.host;
        if (!destination || !target) return;
        target.focus();
        // Focus may synchronously detach a host or revoke owner admission.
        if (admitted() && isCurrent(next, destination) && destination.host === target) {
          onSelect(next, { target });
        }
      },
    } : {};
    return {
      accessibilityRole: "radio" as const, "aria-checked": selectedOption,
      accessibilityState: { checked: selectedOption, disabled: optionDisabled },
      disabled: optionDisabled, ref: attach,
      onPress: () => { if (admitted()) return onSelect(value); },
      ...webProps,
    };
  }

  return Object.assign(option, { label, restoreFocus });
}
