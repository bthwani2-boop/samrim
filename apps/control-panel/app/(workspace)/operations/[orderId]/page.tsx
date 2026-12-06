import { notFound, redirect } from "next/navigation";
import { orderPreparationHref } from "../../../../src/features/operations/order-selection";

export default async function Page({ params, searchParams }: Readonly<{
  params: Promise<{ orderId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const [{ orderId }, query] = await Promise.all([params, searchParams]);
  const href = orderPreparationHref(orderId, query);
  if (href === null) notFound();
  redirect(href);
}
