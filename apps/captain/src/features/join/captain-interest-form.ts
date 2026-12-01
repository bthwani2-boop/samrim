import {
  type CaptainInterestInput,
  type CaptainPhoneType,
  type CaptainVehicleType,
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

function needsPlate(vehicle: CaptainVehicleType) {
  return vehicle === "MOTORCYCLE" || vehicle === "ELECTRIC";
}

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
    ...(needsPlate(draft.vehicle) && draft.plate !== null ? { plateRegistered: draft.plate } : {}),
    phoneType: draft.phoneType,
    experienced: draft.experienced,
    ...(draft.experienced && details ? { experienceDetails: details } : {}),
  };
}

/** One ephemeral visit; DSH remains the only authority for commands and receipts. */
export function createCaptainInterestForm(origin: string) {
  function snapshot(draft: Draft, kind: Kind, message: Message = null) {
    return Object.freeze({
      draft, kind, message, needsPlate: needsPlate(draft.vehicle),
      canSubmit: kind === "editing" && Boolean(origin) && validCaptainInterest(command(draft)),
    });
  }
  const initial = snapshot(emptyDraft, "editing");
  let state = initial;
  let active: AbortController | null = null;
  const listeners = new Set<() => void>();

  function publish(next: typeof state) {
    state = next;
    for (const notify of listeners) notify();
  }
  function canEdit() { return state.kind === "editing"; }
  function setField<K extends keyof Draft>(key: K, value: Draft[K]) {
    if (!canEdit() || state.draft[key] === value) return;
    const draft = { ...state.draft, [key]: value };
    if (key === "vehicle") draft.plate = null;
    if (key === "experienced") draft.details = "";
    publish(snapshot(Object.freeze(draft), "editing"));
  }
  async function submit() {
    if (!state.canSubmit) return;
    const draft = state.draft;
    const input = command(draft);
    const request = new AbortController();
    active = request;
    publish(snapshot(draft, "pending"));
    let next: typeof state;
    try {
      await submitCaptainInterest(origin, input, request.signal);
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
    if (active !== request) return;
    // Release ownership before notifying consumers. Cleanup or a new edit
    // triggered by publication cannot revoke a confirmed receipt.
    active = null;
    publish(next);
  }
  function cancel() {
    const request = active;
    if (!request) return;
    active = null;
    request.abort();
    publish(snapshot(emptyDraft, "unknown"));
  }
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    canEdit,
    setField,
    submit,
    cancel,
  };
}
