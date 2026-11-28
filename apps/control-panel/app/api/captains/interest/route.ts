import { handleCaptainInterestRequest } from "../../../../src/server/transport/captain-interest-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleCaptainInterestRequest(request);
}
