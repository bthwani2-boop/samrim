import type { NextRequest } from "next/server";
import { catalogCommandHTTP } from "../../../../../src/server/catalog-command-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function PUT(request: NextRequest, context: Readonly<{ params: Promise<{ vertical: string }> }>) {
  return catalogCommandHTTP(request, (await context.params).vertical);
}
