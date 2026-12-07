import "antd/dist/reset.css";
import "@bthwani/design-system/theme.css";
import { AntdRegistry } from "@ant-design/nextjs-registry";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import OperatorRoot from "../src/providers/operator-root";
import { canonicalOperatorEntryRedirect, resolveIsolatedOperatorConfig } from "../src/server/operator-passkey-config";

export const metadata = { title: "بثواني — لوحة التحكم", robots: { index: false, follow: false } };

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // Header access keeps the Operator HTML request-rendered, so the CSP nonce is never cached.
  const requestHeaders = await headers();
  const canonical = canonicalOperatorEntryRedirect(requestHeaders.get("host"));
  if (canonical) redirect(canonical);
  const config = resolveIsolatedOperatorConfig(process.env);
  const enabled = config !== null && requestHeaders.get("host") === new URL(config.browserOrigin).host;
  const nonce = requestHeaders.get("x-nonce") ?? "";
  return (
    <html lang="ar" dir="rtl" data-theme="light">
      <body style={{ margin: 0 }}>
        <AntdRegistry>
          <OperatorRoot cspNonce={nonce} enabled={enabled}>{children}</OperatorRoot>
        </AntdRegistry>
      </body>
    </html>
  );
}
