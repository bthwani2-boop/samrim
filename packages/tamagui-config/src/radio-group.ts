import type { ComponentRef } from "react";
import type { Pressable } from "react-native";

type Value = string | boolean | undefined;
type RadioHost = ComponentRef<typeof Pressable>;
type RadioKeyEvent = { nativeEvent: { key: string }; preventDefault(): void };
type HostBinding = { host: RadioHost | null };
export type RadioKeyboardSelection = Readonly<{ target: RadioHost }>;

// A rendered group owns presentation and live option bindings, never the
// consumer's selection authority or asynchronous outcome.
export function createRadioGroup<T extends Value>({ values, selected, disabled = false, web, onSelect, canSelect = () => true }: Readonly<{
  values: readonly T[];
  selected: NoInfer<T> | null;
  disabled?: boolean;
  web: boolean;
  onSelect: (value: NoInfer<T>, keyboard?: RadioKeyboardSelection) => void;
  canSelect?: () => boolean;
}>) {
  const order = [...values];
  const bindings = new Map<T, HostBinding>();
  const selectedIndex = order.indexOf(selected as T);
  const checked = (index: number) => index >= 0 && index === selectedIndex;
  const tabStop = selectedIndex < 0 ? 0 : selectedIndex;

  // The visible mark and accessible checked state are projections of the
  // same selection. A color change alone must not communicate selection.
  function label(value: T, text: string): string {
    return `${checked(order.indexOf(value)) ? "◉" : "○"} ${text}`;
  }
  const allowed = () => !disabled && canSelect();
  const isCurrent = (value: T, binding: HostBinding) =>
    binding.host !== null && bindings.get(value) === binding;

  function restoreFocus(target: RadioHost) {
    if (!web || !allowed() || ![...bindings.values()].some(binding => binding.host === target)) return;
    const document = target.ownerDocument;
    if (!document || !("activeElement" in document) || document.activeElement !== target) return;
    bindings.get(order[tabStop] as T)?.host?.focus();
  }

  function option(value: T) {
    const index = order.indexOf(value);
    const selectedOption = checked(index);
    const binding: HostBinding = { host: null };

    function attach(host: RadioHost | null) {
      binding.host = host;
      if (host && index >= 0) bindings.set(value, binding);
      else if (bindings.get(value) === binding) bindings.delete(value);
    }

    function admitted() {
      return index >= 0 && isCurrent(value, binding) && allowed();
    }

    const webProps = web ? {
      tabIndex: (index >= 0 && !disabled && index === tabStop ? 0 : -1) as 0 | -1,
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
        // Moving focus can synchronously detach a host or revoke admission.
        // Do not dispatch an intent belonging to the superseded render.
        if (admitted() && isCurrent(next, destination) && destination.host === target) {
          onSelect(next, { target });
        }
      },
    } : {};
    return {
      accessibilityRole: "radio" as const, "aria-checked": selectedOption,
      accessibilityState: { checked: selectedOption, disabled }, disabled, ref: attach,
      onPress: () => { if (admitted()) return onSelect(value); },
      ...webProps,
    };
  }

  return Object.assign(option, { label, restoreFocus });
}
