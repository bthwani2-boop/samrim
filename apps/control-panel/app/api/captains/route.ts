import { handleCaptainStandingRequest } from "../../../src/server/transport/captain-standing-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleCaptainStandingRequest(request);
}
