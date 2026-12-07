import { headers } from "next/headers";
import { resolveIsolatedOperatorConfig } from "../../server/operator-passkey-config";
import OperatorEntryClient from "./operator-entry-client";

export default async function OperatorEntryScreen() {
  const requestHeaders = await headers();
  const isolated = resolveIsolatedOperatorConfig(process.env);
  const signInOnThisAddress = isolated &&
    requestHeaders.get("host") === new URL(isolated.browserOrigin).host;
  return <OperatorEntryClient signInOnThisAddress={Boolean(signInOnThisAddress)} bootstrap={isolated?.bootstrap ?? false} recovery={isolated?.recovery ?? false} alternateOrigin={isolated?.browserOrigin ?? null} />;
}
