import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CaptainIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — الكابتن";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function CaptainEntryRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainIdentityGate />
    </>
  );
}
