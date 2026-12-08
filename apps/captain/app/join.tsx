import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import CaptainInterestScreen from "../src/features/join/captain-interest-screen";

const pageTitle = "بثواني — الانضمام ككابتن";

export default function JoinCaptainRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainInterestScreen />
    </>
  );
}
