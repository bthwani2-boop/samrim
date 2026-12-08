import { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session.ts";
import { createNativeCaptainDispatchClient } from "./dispatch-native-readers.ts";

/** Native framework composition for Captain dispatch operations. */
export function createCaptainDispatchClient(session: CaptainSessionView, familyId: string | undefined) {
  return createNativeCaptainDispatchClient(session, familyId, withVerifiedCaptainOwner);
}
