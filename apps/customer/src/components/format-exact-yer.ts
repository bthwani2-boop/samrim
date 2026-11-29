/** Render canonical nonnegative whole YER across owner projections and exact previews. */
const displayLimit = 10n ** 38n;
const canonicalDecimal = /^(?:0|[1-9][0-9]{0,37})$/;

export function formatExactYer(amount: string | bigint): string {
  const exact = typeof amount === "bigint" ? amount :
    typeof amount === "string" && canonicalDecimal.test(amount) ? BigInt(amount) : null;
  if (exact === null || exact < 0n || exact >= displayLimit) throw new RangeError("INVALID_YER_AMOUNT");
  return exact.toLocaleString("ar-YE");
}
