import type { CaptainStanding } from "@bthwani/dsh";
import {
  type BeneficiaryDestinationReadback,
  type CaptainSettlementIntakeInput,
  type CaptainSettlementIntakeReadback,
  type CaptainSettlementIntakeReceipt,
  prepareCaptainSettlementIntakeInput,
  readCurrentCaptainSettlementDestination,
  readCurrentCaptainSettlementIntake,
  recordCurrentCaptainSettlementIntake,
  WltReadError,
} from "@bthwani/wlt";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";
import { type CaptainSessionView, captureCaptainSession } from "../access/captain-session.ts";

export type CaptainSettlementSnapshot = Readonly<{
  actorId: string;
  destination: BeneficiaryDestinationReadback;
  intake: CaptainSettlementIntakeReadback;
}>;

export type CaptainSettlementTransport = Readonly<{
  read(expected: CaptainStanding, signal: AbortSignal): Promise<CaptainSettlementSnapshot>;
  submitIntake(
    expected: CaptainStanding,
    input: CaptainSettlementIntakeInput,
    signal: AbortSignal,
  ): Promise<CaptainSettlementIntakeReceipt>;
}>;

export function createNativeCaptainSettlementTransport(
  session: CaptainSessionView,
  familyId: string | undefined,
  origin: string | undefined,
  withOwner: typeof withVerifiedCaptainOwner,
): CaptainSettlementTransport {
  const initiating = captureCaptainSession(session)?.session ?? null;
  return Object.freeze({
    async read(expected: CaptainStanding, signal: AbortSignal): Promise<CaptainSettlementSnapshot> {
      signal.throwIfAborted();
      if (!origin) throw new WltReadError(503);
      const result = await withOwner(signal, expected, initiating, familyId, false, async (_dsh, bearer, actor, lifetime) => {
        const [destination, intake] = await Promise.all([
          readCurrentCaptainSettlementDestination(origin, bearer, actor, lifetime),
          readCurrentCaptainSettlementIntake(origin, bearer, actor, lifetime),
        ]);
        return { actorId: actor, destination, intake };
      });
      return result.value;
    },
    async submitIntake(
      expected: CaptainStanding,
      input: CaptainSettlementIntakeInput,
      signal: AbortSignal,
    ): Promise<CaptainSettlementIntakeReceipt> {
      signal.throwIfAborted();
      const prepared = prepareCaptainSettlementIntakeInput(input);
      if (!origin) throw new WltReadError(503);
      const result = await withOwner(signal, expected, initiating, familyId, true, (_dsh, bearer, actor, lifetime) =>
        recordCurrentCaptainSettlementIntake(origin, bearer, actor, prepared, lifetime),
      );
      return result.value;
    },
  });
}
