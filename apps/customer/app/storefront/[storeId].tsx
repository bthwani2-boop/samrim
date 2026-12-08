import { isPublicId } from "@bthwani/dsh";
import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import { type Href, Redirect, useLocalSearchParams } from "expo-router";
import { Platform } from "react-native";
import { readStoreBrowseScope } from "../../src/features/stores/store-browse";
import { readLinkedOffer } from "../../src/features/stores/store-detail-loader";
import PublicStoreDetail from "../../src/features/stores/store-detail-screen";

// Public listing does not authorize search indexing of Store sites before release approval.
const pageTitle = "موقع المتجر | بثواني";

export default function FullStorefrontRoute() {
  const { storeId: value, ...params } = useLocalSearchParams<{
    storeId?: string | string[]; city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[]; offer?: string | string[];
  }>();
  const { scope: browse } = readStoreBrowseScope(params, "");
  if (!isPublicId(value)) {
    return <Redirect href={browse.city ? { pathname: "/stores", params: browse } : "/stores"} />;
  }
  const storeId = value;
  if (Platform.OS !== "web") {
    const pathname = `/store/${storeId}`;
    const linked = readLinkedOffer(params.offer);
    const redirectParams = { ...(browse.city ? browse : {}), ...(linked === undefined ? {} : { offer: linked ?? "!" }) };
    return <Redirect href={{ pathname, params: redirectParams } as Href} />;
  }
  // Same public DSH Store/Offer owner as the marketplace, with a wider Web presentation.
  // Never infer checkout eligibility from publication.
  return <><WebDocumentTitle title={pageTitle} description="استعرض معلومات المتجر والعروض المنشورة في بثواني." /><PublicStoreDetail storeID={storeId} fullPage /></>;
}
