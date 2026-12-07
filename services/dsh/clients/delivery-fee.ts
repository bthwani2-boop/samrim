/** Validate the DSH advisory tariff envelope without recalculating the owner tariff.
 * Each metre contributes 1..100000000 YER per kilometre; the owner rounds
 * the cumulative fee up once. The zero-distance fee is exactly zero.
 */
export function isAdvisoryDistanceFee(feeYer: unknown, distanceMetres: unknown): feeYer is string {
  if (typeof distanceMetres !== "number" || !Number.isInteger(distanceMetres) ||
    distanceMetres < 0 || distanceMetres > 2147483647 ||
    typeof feeYer !== "string" || !/^(0|[1-9]\d{0,14})$/.test(feeYer)) return false;
  const distance = BigInt(distanceMetres);
  const fee = BigInt(feeYer);
  return fee >= (distance + 999n) / 1000n && fee <= distance * 100000n;
}
