import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("Customer public discovery uses the DSH browser setting only on Web", async () => {
  const keys = ["EXPO_PUBLIC_DSH_API_URL", "EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN"];
  const previous = keys.map(key => [key, process.env[key]]);
  const oldDev = Object.getOwnPropertyDescriptor(globalThis, "__DEV__");
  let platform = "web";
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native") {
        return { url: "data:text/javascript,export const Platform=" + encodeURIComponent(JSON.stringify({ OS: platform })), shortCircuit: true };
      }
      if (specifier === "expo-device") {
        return { url: "data:text/javascript,export const isDevice=true", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  Object.defineProperty(globalThis, "__DEV__", { value: true, configurable: true });
  try {
    for (const [index, [os, browser, native, expected]] of [
      ["web", undefined, "http://127.0.0.1:3212", "http://dsh.bthwani.localhost:3212"],
      ["web", "http://dsh.bthwani.localhost:4212", "http://127.0.0.1:3212", "http://dsh.bthwani.localhost:4212"],
      ["web", "", "http://127.0.0.1:3212", ""],
      ["android", "http://dsh.bthwani.localhost:3212", "http://127.0.0.1:3212", "http://127.0.0.1:3212"],
      ["android", "http://dsh.bthwani.localhost:3212", "https://public.example", "https://public.example"],
      ["android", "http://dsh.bthwani.localhost:3212", undefined, ""],
    ].entries()) {
      platform = os;
      for (const [key, value] of [[keys[0], native], [keys[1], browser]]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const url = new URL("./owner-configuration.ts", import.meta.url);
      url.searchParams.set("scenario", String(index));
      const { customerOwnerConfiguration } = await import(url.href);
      assert.equal(customerOwnerConfiguration.publicDshOrigin, expected, os + " " + index);
    }
  } finally {
    hooks.deregister();
    if (oldDev) Object.defineProperty(globalThis, "__DEV__", oldDev);
    else Reflect.deleteProperty(globalThis, "__DEV__");
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
