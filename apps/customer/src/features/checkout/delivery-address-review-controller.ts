import type { CustomerAddress, CustomerAddressPage, DeliveryServiceability } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import type { PrivatePresentationScope } from "../access/private-presentation-scope.ts";

type AddressSelection = Pick<CustomerAddress, "id" | "version">;
type Scope = Readonly<{ actorId: string; storeId: string; familyId: string | undefined }>;
type Transport = Readonly<{
  list: (signal: AbortSignal, actor: string, after: string | undefined, familyId: string | undefined) => Promise<{ page: CustomerAddressPage; expiresAt: number; familyId: string | undefined }>;
  verify: (signal: AbortSignal, actor: string, familyId: string | undefined) => Promise<{ actorId: string; sessionExpiresAt: string; familyId?: string | undefined }>;
  serviceability: (actor: string, store: string, address: string, signal: AbortSignal, familyId: string | undefined) => Promise<{ value: DeliveryServiceability; expiresAt: number }>;
}>;
export type DeliveryAddressReviewViewState = Readonly<{
  page: { items: readonly CustomerAddress[]; next: string | undefined } | null;
  selection: CustomerAddress | null;
  current: DeliveryServiceability | null;
  error: boolean;
  busy: boolean;
}>;
export const emptyDeliveryAddressReview: DeliveryAddressReviewViewState = Object.freeze({
  page: null, selection: null, current: null, error: false, busy: false,
});

type Read = { controller: AbortController; pending: boolean };

// One entry owns the latest read generation and its projection, including
// after settlement. The shared foreground scope admits time; DSH admits
// address pages and serviceability. Cancellation and publication are
// synchronous reentry boundaries, never authority for a displaced read.
export function openDeliveryAddressReview(
  scope: PrivatePresentationScope, identity: Scope, transport: Transport,
  publish: (view: DeliveryAddressReviewViewState) => void,
  onSelectionChange?: (address: AddressSelection | null) => void,
) {
  const { actorId, storeId, familyId } = identity;
  const entry = new AbortController();
  let closed = false;
  let latest: Read | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let view = emptyDeliveryAddressReview;

  function active() {
    if (closed) return false;
    const visible = scope.isCurrent();
    return !closed && visible;
  }
  function owns(read: Read) {
    return latest === read && active() && latest === read;
  }
  function reading(read: Read) {
    return owns(read) && read.pending && !read.controller.signal.aborted;
  }
  function retire(read: Read | undefined) {
    if (!read?.pending) return;
    read.pending = false;
    read.controller.abort();
  }
  function update(next: DeliveryAddressReviewViewState) {
    view = Object.freeze(next);
    publish(view);
  }
  function stop(error = false) {
    if (closed) return;
    closed = true;
    const previous = latest;
    latest = undefined;
    clearInterval(timer);
    // Withdraw the projection and parent selection before abort callbacks
    // can enter a successor visit. No private result can now be admitted.
    try {
      update({ ...emptyDeliveryAddressReview, error });
      onSelectionChange?.(null);
    } finally {
      try { retire(previous); }
      finally { entry.abort(); }
    }
  }
  function admit(expiresAt: number | null, read?: Read) {
    const current = () => read ? reading(read) : active();
    if (!current()) return false;
    const admitted = expiresAt !== null && scope.admitExpiry(expiresAt);
    if (!current()) return false;
    if (!admitted) { stop(true); return false; }
    return true;
  }
  function matches(receipt: { page: CustomerAddressPage; familyId: string | undefined }) {
    return receipt.page.actorId === actorId && receipt.familyId === familyId;
  }

  // Reserve the replacement before any observer or cancellation can reenter.
  function reserve(next: DeliveryAddressReviewViewState, clearSelection: boolean) {
    const previous = latest;
    const read: Read = { controller: new AbortController(), pending: true };
    latest = read;
    try {
      update(next);
      if (clearSelection && reading(read)) onSelectionChange?.(null);
    } finally { retire(previous); }
    return read;
  }

  async function load(page: DeliveryAddressReviewViewState["page"]) {
    if (!active() || latest?.pending) return;
    const read = reserve({ ...view, busy: true }, page === null);
    try {
      if (!reading(read)) return;
      const receipt = await transport.list(read.controller.signal, actorId, page?.next, familyId);
      if (!reading(read)) return;
      if (!matches(receipt)) { stop(true); return; }
      if (!admit(receipt.expiresAt, read)) return;
      const items = page ? Object.freeze([...page.items, ...receipt.page.items]) : receipt.page.items;
      read.pending = false;
      update({ ...view, page: Object.freeze({ items, next: receipt.page.nextCursor }), busy: false });
    } catch {
      if (reading(read)) stop(true);
    }
  }

  async function verify() {
    if (!active() || checking) return;
    checking = true;
    try {
      const session = await transport.verify(entry.signal, actorId, familyId);
      if (!active()) return;
      if (session.actorId !== actorId || session.familyId !== familyId) { stop(true); return; }
      admit(identitySessionExpiryMilliseconds(session.sessionExpiresAt));
    } catch {
      if (active()) stop(true);
    } finally { checking = false; }
  }

  async function select(address: CustomerAddress) {
    if (!active() || !view.page?.items.includes(address)) return;
    const read = reserve({ ...view, selection: address, current: null, error: false, busy: true }, true);
    try {
      if (!reading(read)) return;
      const receipt = await transport.serviceability(actorId, storeId, address.id, read.controller.signal, familyId);
      if (!reading(read)) return;
      const value = receipt.value;
      if (value.actorId !== actorId || value.storeId !== storeId || value.addressId !== address.id ||
          (value.evidence && (value.evidence.addressVersion !== address.version || value.evidence.addressCityId !== address.cityId))) {
        stop(true);
        return;
      }
      if (!admit(receipt.expiresAt, read)) return;
      // Keep the settled generation as the owner even after its slot is
      // available. A reentrant selection from publish supersedes it.
      read.pending = false;
      update({ ...view, current: value, busy: false });
      if (value.evidence && owns(read)) onSelectionChange?.({ id: address.id, version: address.version });
    } catch {
      if (owns(read)) stop(true);
    }
  }

  if (active()) {
    timer = setInterval(() => void verify(), 15000);
    void load(null);
  } else stop();
  return {
    select,
    more: async () => {
      if (!active() || latest?.pending || !view.page?.next) return;
      await load(view.page);
    },
    dispose: () => stop(),
  };
}
