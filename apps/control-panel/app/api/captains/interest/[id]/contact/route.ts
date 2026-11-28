import { handleCaptainInterestRequest } from "../../../../../../src/server/transport/captain-interest-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handleCaptainInterestRequest(request, id);
}
