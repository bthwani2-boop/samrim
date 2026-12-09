import type { CaptainStanding } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import {
  type CaptainSettlementIntakeInput,
  createBrowserCaptainSettlement,
  prepareCaptainSettlementIntakeInput,
  resolveWltBrowserOrigin,
} from "@bthwani/wlt";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import { type CaptainSessionView, captureCaptainSession } from "../access/captain-session.ts";
import type { CaptainSettlementSnapshot, CaptainSettlementTransport } from "./captain-settlement-native.ts";

const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const wltOrigin = resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN);

export function createCaptainSettlementTransport(
  session: CaptainSessionView,
  familyId: string | undefined,
): CaptainSettlementTransport {
  const original = captureCaptainSession(session)?.session ?? null;
  return Object.freeze({
    async read(expected: CaptainStanding, signal: AbortSignal): Promise<CaptainSettlementSnapshot> {
      const result = await withCurrentBrowserCaptain(signal, expected, original, familyId, false, async (initiating) => {
        const owner = createBrowserCaptainSettlement(identityOrigin, wltOrigin, initiating);
        const [destination, intake] = await Promise.all([
          owner.readDestination(signal),
          owner.readIntake(signal),
        ]);
        return {
          value: { actorId: initiating.actorId, destination: destination.value, intake: intake.value },
          expiresAt: Math.min(destination.expiresAt, intake.expiresAt),
        };
      });
      return result.value;
    },
    async submitIntake(expected: CaptainStanding, input: CaptainSettlementIntakeInput, signal: AbortSignal) {
      signal.throwIfAborted();
      const prepared = prepareCaptainSettlementIntakeInput(input);
      const result = await withCurrentBrowserCaptain(signal, expected, original, familyId, true, (initiating) =>
        createBrowserCaptainSettlement(identityOrigin, wltOrigin, initiating).recordIntake(prepared, signal),
      );
      return result.value;
    },
  });
}
