import {
  createBrowserMerchantCatalogImport,
  type MerchantCatalogImportChange,
  type MerchantCatalogImportResult,
  merchantCatalogImport,
  prepareMerchantCatalogImport,
} from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";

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
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      merchantCatalogImport(origin, actorId, storeId, runId, bearer, method, signal, prepared.change, offset),
    actorId, method !== "GET");
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantCatalogImport(identity, dsh, requireMerchantBrowserSession(actorId, session))(storeId,runId,method,signal,prepared.change,offset)).value;
}
