import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CaptainInterestScreen from "../src/features/join/captain-interest-screen";

const pageTitle = "بثواني — الانضمام ككابتن";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function JoinCaptainRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainInterestScreen />
    </>
  );
}
