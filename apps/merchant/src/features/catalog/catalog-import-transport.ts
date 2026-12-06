import {
  type MerchantCatalogImportChange,
  type MerchantCatalogImportResult,
  merchantCatalogImport,
  prepareMerchantCatalogImport,
} from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access";
import { directMerchantCatalog } from "../access/merchant-owner-web.ts";

type ImportMethod = "GET" | "PUT" | "PATCH";

export async function requestCatalogImport(
  actorId: string,
  storeId: string,
  runId: string,
  method: ImportMethod,
  signal: AbortSignal,
  change?: MerchantCatalogImportChange,
  offset = 0, session?: MerchantSession,
): Promise<MerchantCatalogImportResult> {
  const prepared = prepareMerchantCatalogImport(actorId, storeId, runId, method, change, offset);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      merchantCatalogImport(origin, actorId, storeId, runId, bearer, method, signal, prepared.change, offset),
    actorId, method !== "GET");
  }
  return (await directMerchantCatalog(actorId,session).importRun(storeId,runId,method,signal,prepared.change,offset)).value;
}
