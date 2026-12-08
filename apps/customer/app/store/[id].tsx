import { isPublicId } from "@bthwani/dsh";
import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import { Redirect, useLocalSearchParams } from "expo-router";
import { readStoreBrowseScope } from "../../src/features/stores/store-browse";
import PublicStoreDetail from "../../src/features/stores/store-detail-screen";

const pageTitle = "بثواني — تفاصيل المتجر";

export default function StoreRoute() {
  const { id: value, ...params } = useLocalSearchParams<{
    id?: string | string[]; city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[];
  }>();
  if (!isPublicId(value)) {
    const { scope: browse } = readStoreBrowseScope(params, "");
    return <Redirect href={browse.city ? { pathname: "/stores", params: browse } : "/stores"} />;
  }
  return <><WebDocumentTitle title={pageTitle} /><PublicStoreDetail storeID={value} /></>;
}
