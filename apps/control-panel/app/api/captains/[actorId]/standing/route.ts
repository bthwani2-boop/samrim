import { handleCaptainStandingRequest } from "../../../../../src/server/transport/captain-standing-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: Readonly<{ params: Promise<{ actorId: string }> }>) {
  const { actorId } = await context.params;
  return handleCaptainStandingRequest(request, actorId);
}

export async function PATCH(request: Request, context: Readonly<{ params: Promise<{ actorId: string }> }>) {
  const { actorId } = await context.params;
  return handleCaptainStandingRequest(request, actorId);
}
