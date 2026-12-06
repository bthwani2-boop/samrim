import { operatorBrowserOrigin } from "../features/session/operator-topology.ts";

type Settings = Readonly<Record<string, string | undefined>>;
type OperatorEntryConfig = Readonly<{ browserOrigin: string; bootstrap: boolean; recovery: boolean }>;

// A fixed UI entry redirect does not authorize any owner operation.
export function canonicalOperatorEntryRedirect(host: string | null): string | null {
  return host === "127.0.0.1:13000" ? operatorBrowserOrigin + "/" : null;
}

/** Production remains closed. The presentation flags cannot override owner authorization. */
export function resolveIsolatedOperatorConfig(env: Settings): OperatorEntryConfig | null {
  if (env.NODE_ENV !== "development" || env.BTHWANI_ISOLATED_TEST_MODE !== "true" ||
      env.OPERATOR_ENABLE_ISOLATED_PASSKEY !== "true") return null;
  return { browserOrigin: operatorBrowserOrigin,
    bootstrap: env.OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP === "true",
    recovery: env.OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY === "true" };
}
