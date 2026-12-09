import { Platform } from "react-native";
import { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session.ts";
import { captainOwnerConfiguration } from "../access/owner-configuration";
import {
  type CaptainSettlementSnapshot,
  type CaptainSettlementTransport,
  createNativeCaptainSettlementTransport,
} from "./captain-settlement-native.ts";

export type { CaptainSettlementSnapshot, CaptainSettlementTransport };

export function createCaptainSettlementTransport(
  session: CaptainSessionView,
  familyId: string | undefined,
): CaptainSettlementTransport {
  return createNativeCaptainSettlementTransport(
    session,
    familyId,
    captainOwnerConfiguration(Platform.OS, __DEV__).wltOrigin,
    withVerifiedCaptainOwner,
  );
}
