"use client";

import { useEffect } from "react";
import { useOperatorSession } from "../../../../src/features/session/operator-session-context";

// Preserve issued links only after a fresh Identity workspace projection.
export default function LegacyFinanceRoute() {
  const state = useOperatorSession();
  const admitted = state.status === "verified" && state.access.grants.includes("finance");
  useEffect(() => { if (admitted) window.location.replace("/finance/merchant-commission-receivables"); }, [admitted]);
  return null;
}
