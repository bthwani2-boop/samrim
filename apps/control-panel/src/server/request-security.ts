import "server-only";
import { NextResponse } from "next/server";

/** Private Operator API responses must never be stored or disclose referrers. */
export const privateResponseHeaders = Object.freeze({
  "Cache-Control": "private, no-store, max-age=0",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
});

export function unavailableSessionResponse() {
  return NextResponse.json(
    { code: "OPERATOR_SESSION_UNAVAILABLE", message: "جلسة المشغّل غير متاحة للتحقق حاليًا" },
    { status: 503, headers: privateResponseHeaders },
  );
}
