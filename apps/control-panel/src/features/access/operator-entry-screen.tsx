import OperatorEntryClient from "./operator-entry-client";

declare const __BTHWANI_OPERATOR_ISOLATED_CONFIG__: Readonly<{
  browserOrigin: string;
  bootstrap: boolean;
  recovery: boolean;
}> | null;

export function readIsolatedOperatorEntryConfig() {
  return typeof __BTHWANI_OPERATOR_ISOLATED_CONFIG__ === "undefined" ? null : __BTHWANI_OPERATOR_ISOLATED_CONFIG__;
}

export default function OperatorEntryScreen() {
  const isolated = readIsolatedOperatorEntryConfig();
  const signInOnThisAddress =
    isolated !== null &&
    typeof window !== "undefined" &&
    window.location.host === new URL(isolated.browserOrigin).host;
  return (
    <OperatorEntryClient
      signInOnThisAddress={signInOnThisAddress}
      bootstrap={isolated?.bootstrap ?? false}
      recovery={isolated?.recovery ?? false}
      alternateOrigin={isolated?.browserOrigin ?? null}
    />
  );
}
