import {
  type CaptainInterestInput,
  type CaptainPhoneType,
  type CaptainVehicleType,
  captainInterestRequiresPlate,
  DshPublicError,
  submitCaptainInterest,
  validCaptainInterest,
} from "@bthwani/dsh";

type Draft = Readonly<{
  name: string;
  phone: string;
  city: string;
  district: string;
  vehicle: CaptainVehicleType;
  plate: boolean | null;
  phoneType: CaptainPhoneType;
  experienced: boolean;
  details: string;
}>;
type Kind = "editing" | "pending" | "received" | "unknown" | "unavailable";
type Message = "invalid" | "rate-limited" | null;
const emptyDraft: Draft = Object.freeze({
  name: "", phone: "", city: "", district: "", vehicle: "MOTORCYCLE",
  plate: null, phoneType: "SMART", experienced: false, details: "",
});

// Normalize only Unicode Space_Separator characters at the two edges.
// A single-character predicate and two monotonic scans cannot backtrack
// across interior runs. Preserve controls, BOM and malformed Unicode for
// the canonical DSH validator, and preserve the original editable draft.
const ordinarySpace = /\p{Zs}/u;
function trimSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && ordinarySpace.test(value.charAt(start))) start++;
  while (end > start && ordinarySpace.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}
function command(draft: Draft): CaptainInterestInput {
  const details = trimSpaces(draft.details);
  return {
    name: trimSpaces(draft.name),
    phone: trimSpaces(draft.phone).replace(/[٠-٩۰-۹]/g, digit =>
      String(digit.charCodeAt(0) - (digit <= "٩" ? 0x660 : 0x6f0))),
    city: trimSpaces(draft.city),
    district: trimSpaces(draft.district),
    vehicleType: draft.vehicle,
    ...(captainInterestRequiresPlate(draft.vehicle) && draft.plate !== null ? { plateRegistered: draft.plate } : {}),
    phoneType: draft.phoneType,
    experienced: draft.experienced,
    ...(draft.experienced && details ? { experienceDetails: details } : {}),
  };
}

type FormView = Readonly<{
  draft: Draft; kind: Kind; message: Message; needsPlate: boolean;
  canSubmit: boolean; interaction: object | null;
}>;
type Request = { controller: AbortController; dispatched: boolean };

/** One route visit on Web or Native. DSH owns commands and receipts; this owner
 * withdraws interaction authority before retiring an unsubmitted draft. */
export function createCaptainInterestForm(origin: string) {
  let interaction: object | null = null;
  type Binding = { admit: () => boolean };
  let binding: Binding | null = null;
  let active: Request | null = null;
  const listeners = new Set<() => void>();

  function snapshot(draft: Draft, kind: Kind, message: Message = null): FormView {
    return Object.freeze({
      draft, kind, message, needsPlate: captainInterestRequiresPlate(draft.vehicle), interaction,
      canSubmit: interaction !== null && kind === "editing" && Boolean(origin) && validCaptainInterest(command(draft)),
    });
  }
  const initial = snapshot(emptyDraft, "editing");
  let state = initial;

  function publish(next: FormView) {
    state = next;
    for (const notify of listeners) notify();
  }

  function visible() {
    return interaction !== null && binding?.admit() === true;
  }

  function owns(expected: object | null) {
    if (interaction === null || interaction !== expected) return false;
    if (visible()) return true;
    withdraw(false);
    return false;
  }

  function canEdit(expected: object | null) {
    return owns(expected) && state.kind === "editing";
  }

  function setField<K extends keyof Draft>(expected: object | null, key: K, value: Draft[K]) {
    if (!canEdit(expected) || state.draft[key] === value) return;
    const draft = { ...state.draft, [key]: value };
    if (key === "vehicle") draft.plate = null;
    if (key === "experienced") draft.details = "";
    publish(snapshot(Object.freeze(draft), "editing"));
  }

  async function submit(expected: FormView) {
    if (state !== expected || !state.canSubmit || !canEdit(expected.interaction)) return;
    const draft = state.draft;
    const input = command(draft);
    const request: Request = { controller: new AbortController(), dispatched: false };
    active = request;
    publish(snapshot(draft, "pending"));
    // A synchronous subscriber can retire the visit before SDK dispatch.
    if (active !== request || !owns(expected.interaction)) return;
    let next: FormView;
    try {
      request.dispatched = true;
      await submitCaptainInterest(origin, input, request.controller.signal);
      next = snapshot(emptyDraft, "received");
    } catch (reason) {
      if (reason instanceof DshPublicError && reason.status === 400 && reason.code === "INVALID_REQUEST") {
        next = snapshot(draft, "editing", "invalid");
      } else if (reason instanceof DshPublicError && reason.status === 429 && reason.code === "RATE_LIMITED") {
        next = snapshot(draft, "editing", "rate-limited");
      } else if (reason instanceof DshPublicError && reason.status === 0 &&
        ["DSH_ENDPOINT_NOT_CONFIGURED", "DSH_ENDPOINT_INVALID", "DSH_ENDPOINT_UNSAFE"].includes(reason.code)) {
        next = snapshot(emptyDraft, "unavailable");
      } else {
        next = snapshot(emptyDraft, "unknown");
      }
    }
    if (active !== request || !owns(expected.interaction)) return;
    active = null;
    publish(next);
  }

  function withdraw(dispose: boolean) {
    const request = active;
    interaction = null;
    active = null;
    const kind = request ? request.dispatched ? "unknown" : "editing" : state.kind;
    const draft = kind === "editing" && !dispose ? state.draft : emptyDraft;
    // A dispatched attempt cannot be replayed on return. Unsent drafts survive
    // temporary interaction loss only; leaving the route retires their contact data.
    try { publish(snapshot(draft, kind, dispose || request ? null : state.message)); }
    finally { request?.controller.abort(); }
  }

  function activate(token: Binding) {
    if (binding !== token || interaction !== null || !token.admit()) return;
    interaction = {};
    publish(snapshot(state.draft, state.kind, state.message));
  }

  function focus(enabled: boolean, admit: () => boolean) {
    const previous = binding;
    const token: Binding = { admit };
    binding = token;
    if (previous !== null) withdraw(true);
    if (enabled) activate(token);
    return {
      setActive(next: boolean) {
        if (binding !== token) return;
        if (next && token.admit()) activate(token);
        else if (interaction !== null) withdraw(false);
      },
      dispose() {
        if (binding !== token) return;
        binding = null;
        withdraw(true);
      },
    };
  }

  return {
    getSnapshot: () => interaction !== null && !visible() ? initial : state,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    canEdit,
    setField,
    submit,
    focus,
  };
}
