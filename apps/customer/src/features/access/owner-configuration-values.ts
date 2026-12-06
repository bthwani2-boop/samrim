import { isolatedNativeDshOrigin, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";

type ConfigurationInputs = Readonly<{
  platform: string;
  isDevice: boolean | null | undefined;
  development: boolean;
  identity?: string | undefined;
  dsh?: string | undefined;
  wlt?: string | undefined;
  browserDsh?: string | undefined;
  publicDsh?: string | undefined;
  initialCity?: string | undefined;
  customerWebOrigin?: string | undefined;
}>;

/** Compose the original SDK endpoint selectors; never grant owner authority. */
export function resolveCustomerOwnerConfiguration(input: ConfigurationInputs) {
  const { platform, isDevice, development, identity, dsh, wlt, browserDsh, publicDsh, initialCity, customerWebOrigin } = input;
  return Object.freeze({
    nativeIdentityOrigin: isolatedIdentityStorageOrigin(identity),
    nativeDshOrigin: isolatedNativeDshOrigin(platform, isDevice, identity, dsh, development),
    nativeWltOrigin: isolatedNativeWltOrigin(platform, isDevice, identity, wlt, development),
    publicDshOrigin: platform === "web" ? resolveDshBrowserOrigin(browserDsh) : publicDsh ?? "",
    initialCity: initialCity ?? "sanaa",
    customerWebOrigin,
  });
}
