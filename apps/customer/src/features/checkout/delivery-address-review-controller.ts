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

// One feature entry borrows the canonical foreground/evidence lifetime.
// It owns only its address selection, pagination and owner requests.
export function openDeliveryAddressReview(
  scope: PrivatePresentationScope, identity: Scope, transport: Transport,
  publish: (view: DeliveryAddressReviewViewState) => void,
  onSelectionChange?: (address: AddressSelection | null) => void,
) {
  const { actorId, storeId, familyId } = identity;
  const entry = new AbortController();
  let request: AbortController | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let view = emptyDeliveryAddressReview;

  function active() {
    return !entry.signal.aborted && scope.isCurrent();
  }
  function update(next: DeliveryAddressReviewViewState) {
    view = next;
    publish(next);
  }
  function stop(error = false) {
    if (entry.signal.aborted) return;
    entry.abort();
    request?.abort();
    request = null;
    clearInterval(timer);
    update({ ...emptyDeliveryAddressReview, error });
    onSelectionChange?.(null);
  }
  function admit(expiresAt: number | null) {
    if (!active()) return false;
    if (expiresAt !== null && scope.admitExpiry(expiresAt)) return true;
    stop(true);
    return false;
  }
  function matches(receipt: { page: CustomerAddressPage; familyId: string | undefined }) {
    return receipt.page.actorId === actorId && receipt.familyId === familyId;
  }
  async function load() {
    if (!active()) return;
    try {
      const receipt = await transport.list(entry.signal, actorId, undefined, familyId);
      if (!active()) return;
      if (!matches(receipt)) { stop(true); return; }
      if (!admit(receipt.expiresAt)) return;
      update({ ...emptyDeliveryAddressReview, page: { items: receipt.page.items, next: receipt.page.nextCursor } });
    } catch {
      if (active()) stop(true);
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
    } finally {
      checking = false;
    }
  }
  function owns(controller: AbortController) {
    return active() && request === controller && !controller.signal.aborted;
  }
  async function select(address: CustomerAddress) {
    if (!active() || !view.page?.items.includes(address)) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    update({ ...view, selection: address, current: null, error: false, busy: true });
    onSelectionChange?.(null);
    try {
      if (!owns(controller)) return;
      const receipt = await transport.serviceability(actorId, storeId, address.id, controller.signal, familyId);
      if (!owns(controller)) return;
      const value = receipt.value;
      if (value.actorId !== actorId || value.storeId !== storeId || value.addressId !== address.id ||
          (value.evidence && (value.evidence.addressVersion !== address.version || value.evidence.addressCityId !== address.cityId))) {
        stop(true);
        return;
      }
      if (!admit(receipt.expiresAt) || !owns(controller)) return;
      update({ ...view, current: value, busy: false });
      if (value.evidence && owns(controller)) onSelectionChange?.({ id: address.id, version: address.version });
    } catch {
      if (owns(controller)) stop(true);
    } finally {
      if (request === controller) request = null;
    }
  }
  async function more() {
    const page = view.page;
    if (!active() || request || !page?.next) return;
    const controller = new AbortController();
    request = controller;
    update({ ...view, busy: true });
    try {
      if (!owns(controller)) return;
      const receipt = await transport.list(controller.signal, actorId, page.next, familyId);
      if (!owns(controller)) return;
      if (!matches(receipt)) { stop(true); return; }
      if (!admit(receipt.expiresAt) || !owns(controller)) return;
      update({ ...view, page: { items: [...page.items, ...receipt.page.items], next: receipt.page.nextCursor }, busy: false });
    } catch {
      if (owns(controller)) stop(true);
    } finally {
      if (request === controller) request = null;
    }
  }

  if (active()) {
    publish(view);
    onSelectionChange?.(null);
    timer = setInterval(() => void verify(), 15000);
    void load();
  } else {
    entry.abort();
  }
  return { select, more, dispose: () => stop() };
}
