import assert from "node:assert/strict";
import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";

const familyId = "12345678-1234-4234-8234-123456789abc";
export const replacementFamilyId = "12345678-1234-4234-8234-123456789abd";
export const session = (actorId = "operator-a", sessionExpiresAt = new Date(Date.now() + 120000).toISOString()) =>
  ({ actorId, role: "operator", familyId, sessionExpiresAt });
export const json = (body, status = 200) => Response.json(body, {status, headers: {"Cache-Control": "no-store"}});
export function browserLocation(t) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {configurable: true, value: {origin: "http://localhost:13000"}});
  t.after(() => before ? Object.defineProperty(globalThis,"location",before) : Reflect.deleteProperty(globalThis,"location"));
}
export function currentSession(bound, overrides = {}) {
  const {familyId, ...session} = bound;
  return {enabled:true, renewalRequired:false, session, familyId, ...overrides};
}
/** Synthetic wire fixture only. Exercise the real Identity and DSH SDKs.
 * Count DSH calls separately from Identity admission and final observation.
 * Never translate retired relay paths or error envelopes. */
export function mockDsh(t, bound, handler, operation) {
  browserLocation(t);
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const owner = t.mock.fn(handler);
  let current = bound, admitted = 0, denied = false;
  const events = [];
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis,"fetch");
  assert.ok(previousFetch, "native fetch descriptor required");
  const fetch = t.mock.fn(async (raw,init)=>{
    const url = String(raw);
    if(url === identityDevelopmentBrowserOrigin + "/v1/browser/sessions/current") {
      assert.equal(init.credentials,"include");
      assert.equal(init.method,"GET");
      events.push("observe");
      return json(currentSession(current));
    }
    if(url === identityDevelopmentBrowserOrigin + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.credentials,"include");
      assert.equal(init.headers["X-Session-Context"], "operator:"+encodeURIComponent(bound.actorId)+":"+bound.familyId);
      const selected = init.headers["X-Bthwani-Owner-Operation"];
      admitted++;
      assert.ok(selected);
      if(operation) assert.equal(selected, typeof operation === "function" ? operation() : operation);
      events.push(selected);
      return denied ? json({error:"FORBIDDEN"},403) : json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.ok(url.startsWith(dshDevelopmentBrowserOrigin+"/v1/"), "unexpected direct destination "+url);
    assert.equal(init.credentials,"omit");
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    assert.ok(admitted, "DSH dispatch before Identity grant");
    admitted--;
    events.push("dsh");
    return owner(url, init);
  });
  Object.defineProperty(globalThis,"fetch",{...previousFetch,value:fetch});
  t.after(()=>Object.defineProperty(globalThis,"fetch",previousFetch));
  return Object.assign(owner,{events,replaceFamily(){current={...current,familyId:replacementFamilyId}},deny(){denied=true}});
}
