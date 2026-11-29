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

/** Preserve documented caller rejection; never expose an owner error body or
 * treat an undocumented status as a confirmed rejection. */
export function passkeyFailureResponse(status: number, acceptsUnauthorized = false) {
  if (status === 400) {
    return NextResponse.json({ code: "INVALID_REQUEST" }, { status: 400, headers: privateResponseHeaders });
  }
  if (status === 401 && acceptsUnauthorized) {
    return NextResponse.json({ code: "UNAUTHORIZED" }, { status: 401, headers: privateResponseHeaders });
  }
  return NextResponse.json({ code: "OWNER_UNAVAILABLE" }, { status: 503, headers: privateResponseHeaders });
}
