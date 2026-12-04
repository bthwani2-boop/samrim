import { isOrderId, isPublicId } from "@bthwani/dsh";
import { notFound, redirect } from "next/navigation";
import { admitsRouteQuery } from "../../../../src/features/route-admission/query";

export default async function Page({ params, searchParams }: Readonly<{
  params: Promise<{ orderId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const [{ orderId }, query] = await Promise.all([params, searchParams]);
  if (!isOrderId(orderId) || !admitsRouteQuery(query, ["storeId"])) notFound();
  const selection = new URLSearchParams({ orderId });
  if (Object.hasOwn(query, "storeId")) {
    if (!isPublicId(query.storeId)) notFound();
    selection.set("storeId", query.storeId);
  }
  redirect(`/operations?${selection}`);
}
