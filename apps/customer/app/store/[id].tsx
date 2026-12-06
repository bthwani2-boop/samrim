import { isPublicId } from "@bthwani/dsh";
import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import { Redirect, useLocalSearchParams } from "expo-router";
import type { Metadata } from "expo-router/server";
import { readStoreBrowseScope } from "../../src/features/stores/store-browse";
import PublicStoreDetail from "../../src/features/stores/store-detail-screen";

const pageTitle = "بثواني — تفاصيل المتجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function StoreRoute() {
  const { id: value, ...params } = useLocalSearchParams<{
    id?: string | string[]; city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[];
  }>();
  if (!isPublicId(value)) {
    const browse = readStoreBrowseScope(params, "");
    return <Redirect href={browse.city ? { pathname: "/stores", params: browse } : "/stores"} />;
  }
  return <><WebDocumentTitle title={pageTitle} /><PublicStoreDetail storeID={value} /></>;
}
