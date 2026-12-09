import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { validAssertion, validInitialOperatorPayload } from "../../services/identity/clients/index.ts";
import { eventually, navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

const proof = Buffer.alloc(32, 10).toString("base64url");
const ceremonyId = Buffer.alloc(32, 11).toString("base64url");
const credential = { type: "public-key", id: "synthetic", rawId: "synthetic", response: {} };

// Synthetic values only: the owner fixture tests HTTP outcomes, not WebAuthn proofs.
const cases = [
  ["options", null, "authentication/options", 200, false],
  ["authentication", { ceremonyId, credential }, "authentication", 200, true],
];
const retiredEnrollment = [
  ["bootstrap/options", { proof }, "bootstrap/options", 200, true],
  ["bootstrap", { proof, ceremonyId, credential }, "bootstrap", 201, true],
  ["recovery/options", { proof }, "recovery/options", 200, true],
  ["recovery", { proof, ceremonyId, credential }, "recovery", 200, true],
];

function noncanonicalAlias(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(value.at(-1));
  assert.ok(last >= 0 && last % 4 === 0);
  const alias = value.slice(0, -1) + alphabet[last + 1];
  assert.deepEqual(Buffer.from(alias, "base64url"), Buffer.from(value, "base64url"));
  assert.notEqual(alias, value);
  return alias;
}

test("Passkey synthetic fixtures satisfy actual request admission; same-byte aliases do not", () => {
  assert.notEqual(proof, ceremonyId);
  for (const [route, body] of [...cases, ...retiredEnrollment]) {
    if (!body) continue;
    const admit = route === "authentication" ? validAssertion : value => validInitialOperatorPayload(value, !route.endsWith("/options"));
    assert.equal(admit(body), true, route);
    for (const member of ["proof", "ceremonyId"].filter(key => Object.hasOwn(body, key))) {
      assert.equal(admit({ ...body, [member]: noncanonicalAlias(body[member]) }), false, route + " " + member);
    }
  }
});


test("Operator passkey uses native Chromium WebAuthn and direct Identity session admission", { timeout: 120000 }, async () => {
  await withOperatorBrowser(async ui => {
    const bound = principal("operator-passkey");
    const optionsPath = "/v1/browser/sessions/passkey/options";
    const finishPath = "/v1/browser/sessions/passkey";
    const challenge = Buffer.alloc(32, 27).toString("base64url");
    let mode = "invalid", optionsCount = 0, finishes = 0, credentialId, publicKey;
    const installed = () => {
      const {familyId,...session} = bound;
      return {enabled:true,session,familyId,renewalRequired:false};
    };
    ui.onIdentity(async (event, send) => {
      if (event.path === optionsPath) {
        assert.equal(event.method,"POST");
        assert.equal(event.headers["x-bthwani-session"],"1");
        assert.equal(event.body,null);
        optionsCount++;
        if(mode==="invalid"){await send({error:"INVALID_REQUEST"},400);return true}
        if(mode==="unavailable"){await send({error:"OWNER_UNAVAILABLE"},503);return true}
        if(mode==="foreign"){await send({ceremonyId,options:{publicKey:{challenge,rpId:"foreign.invalid",userVerification:"required"}}});return true}
        await send({ceremonyId,options:{publicKey:{challenge,rpId:"localhost",userVerification:"required",allowCredentials:[{id:credentialId,type:"public-key"}],timeout:10000}}});
        return true;
      }
      if(event.path===finishPath){
        assert.equal(event.method,"POST");
        assert.equal(event.headers["x-bthwani-session"],"1");
        assert.equal(validAssertion(event.body),true);
        assert.equal(event.body.ceremonyId,ceremonyId);
        const credential=event.body.credential;
        assert.equal(credential.id,credentialId);
        assert.equal(credential.rawId,credentialId);
        const response=credential.response;
        const client=Buffer.from(response.clientDataJSON,"base64url");
        const data=JSON.parse(client);
        assert.equal(data.challenge,challenge);
        assert.equal(data.type,"webauthn.get");
        assert.equal(data.origin,"http://localhost:13000");
        const auth=Buffer.from(response.authenticatorData,"base64url");
        assert.deepEqual(auth.subarray(0,32),createHash("sha256").update("localhost").digest());
        assert.equal(auth[32]&5,5,"user presence and verification are required");
        assert.equal(verify("sha256",Buffer.concat([auth,createHash("sha256").update(client).digest()]),publicKey,Buffer.from(response.signature,"base64url")),true);
        finishes++;
        if(mode==="reject"){await send({error:"UNAUTHORIZED"},401);return true}
        if(mode==="unconfirmed") {
          await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));});
        }
        if(mode==="installed")ui.setSession(bound,["finance"]);
        await send(installed());
        return true;
      }
      return false;
    });
    const page=await ui.page();
    await navigate(page,"/");
    const signIn=page.locator("#operator-passkey-sign-in");
    await signIn.waitFor();
    const cdp=await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const {authenticatorId}=await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
      protocol:"ctap2",transport:"internal",hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true,
    }});
    try {
      credentialId=await page.evaluate(async () => {
        const value=await navigator.credentials.create({publicKey:{
          rp:{id:"localhost",name:"Synthetic Operator"},
          user:{id:new Uint8Array(32).fill(3),name:"synthetic",displayName:"Synthetic Operator"},
          challenge:new Uint8Array(32).fill(8),pubKeyCredParams:[{type:"public-key",alg:-7}],
          authenticatorSelection:{residentKey:"required",userVerification:"required"},timeout:10000,
        }});
        return value.id;
      });
      const {credentials}=await cdp.send("WebAuthn.getCredentials",{authenticatorId});
      assert.equal(credentials.length,1);
      publicKey=createPublicKey(createPrivateKey({key:Buffer.from(credentials[0].privateKey,"base64"),format:"der",type:"pkcs8"}));
      for(const state of ["invalid","unavailable","foreign"]){
        mode=state;
        await signIn.click();
        await eventually(()=>optionsCount===["invalid","unavailable","foreign"].indexOf(state)+1,"expected ceremony options not dispatched");
        await eventually(async()=>await signIn.isEnabled()&&await page.getByRole("alert").count()>0,"options failure did not settle");
        assert.equal(finishes,0);
      }
      mode="reject";await signIn.click();
      await eventually(()=>finishes===1,"native assertion was not delivered");
      await eventually(async()=>await signIn.isEnabled()&&await page.getByRole("alert").count()>0,"definitive denial did not settle");
      mode="unconfirmed";await signIn.click();
      await eventually(()=>finishes===2,"unknown cookie installation case was not delivered");
      const restoreLabel="\u0627\u0644\u062a\u062d\u0642\u0642 \u0645\u0646 \u0627\u0644\u062c\u0644\u0633\u0629 \u0644\u062f\u0649 Identity";
      await eventually(async()=>await signIn.isEnabled()&&(await signIn.innerText()).trim()===restoreLabel,"unknown result did not require restoration");
      await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));});
      await eventually(async()=>await signIn.isEnabled()&&(await signIn.innerText()).trim()===restoreLabel,"focus discarded unknown sign-in settlement");
      const before=optionsCount;
      await signIn.click();
      await page.waitForLoadState("domcontentloaded");
      await page.locator("#operator-passkey-sign-in").waitFor();
      assert.equal(optionsCount,before,"restoring an unknown receipt must not initiate another ceremony");
      mode="installed";await page.locator("#operator-passkey-sign-in").click();
      await page.waitForURL("**/workspace",{timeout:30000});
      assert.equal(finishes,3);
      assert.equal(optionsCount,6);
      assert.ok(ui.events.filter(e=>e.owner==="identity"&&e.path==="/v1/browser/sessions/current").length>3);
    } finally {
      await cdp.send("WebAuthn.removeVirtualAuthenticator",{authenticatorId}).catch(()=>{});
      await cdp.detach().catch(()=>{});
      await page.close();
    }
  });
});

test("Initial Operator enrollment retains uncertain outcome across focus verification", { timeout: 120000 }, async () => {
  await withOperatorBrowser(async ui => {
    const base="/v1/browser/operators/passkey/bootstrap";
    const challenge=Buffer.alloc(32,29).toString("base64url");
    const userId=Buffer.alloc(32,31).toString("base64url");
    let options=0, finishes=0, mode="unknown";
    let page;
    ui.onIdentity(async(req,send)=>{
      if(req.path===base+"/options"){
        assert.equal(req.method,"POST");
        assert.deepEqual(req.body,{proof});
        options++;
        await send({ceremonyId,options:{publicKey:{
          challenge,rp:{id:"localhost",name:"Synthetic Operator"},
          user:{id:userId,name:"synthetic-enrollment",displayName:"Synthetic enrollment"},
          pubKeyCredParams:[{type:"public-key",alg:-7}],
          authenticatorSelection:{residentKey:"required",userVerification:"required"},
          attestation:"none",timeout:10000,
        }}});
        return true;
      }
      if(req.path!==base)return false;
      assert.equal(req.method,"POST");
      assert.equal(validInitialOperatorPayload(req.body,true),true);
      assert.equal(req.body.proof,proof);
      assert.equal(req.body.ceremonyId,ceremonyId);
      const client=JSON.parse(Buffer.from(req.body.credential.response.clientDataJSON,"base64url"));
      assert.equal(client.type,"webauthn.create");
      assert.equal(client.challenge,challenge);
      assert.equal(client.origin,"http://localhost:13000");
      finishes++;
      assert.equal(await page.locator("#operator-passkey-sign-in").isDisabled(),true,"sign-in cannot overlap enrollment");
      // Simulate a genuine browser activation while owner settlement is outstanding.
      // The entry component must retain the mounted ceremony instead of admitting another.
      await page.evaluate(()=>{
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
      if(mode==="unknown")await send({registered:true,unexpected:true},201);
      else await send({registered:true},201);
      return true;
    });
    page=await ui.page();
    await navigate(page,"/");
    const input=page.locator("#operator-bootstrap-proof");
    await input.waitFor();
    const cdp=await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const {authenticatorId}=await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
      protocol:"ctap2",transport:"internal",hasResidentKey:true,hasUserVerification:true,
      isUserVerified:true,automaticPresenceSimulation:true,
    }});
    const section=page.locator('section[aria-labelledby="operator-root-bootstrap-title"]');
    const submit=section.getByRole("button",{name:"تسجيل مفتاح عبر Windows Hello",exact:true});
    try{
      await input.fill(noncanonicalAlias(proof));
      assert.equal(await submit.isDisabled(),true);
      assert.equal(options,0);
      await input.fill(proof);
      await submit.click();
      await eventually(()=>finishes===1,"native enrollment did not reach Identity");
      await section.locator('a[href="#operator-passkey-sign-in"]').waitFor({timeout:15000});
      assert.equal(await input.inputValue(),"");
      assert.equal(await input.isDisabled(),true);
      assert.equal(await submit.isDisabled(),true);
      await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));});
      await page.locator("#operator-passkey-sign-in").waitFor();
      assert.equal(await section.locator('a[href="#operator-passkey-sign-in"]').count(),1);
      assert.equal(await submit.isDisabled(),true);
      assert.equal(options,1);
      assert.equal(finishes,1);
      // Only a new admitted document permits a fresh ceremony.
      mode="confirmed";
      await navigate(page,"/");
      await input.fill(proof);
      await submit.click();
      await eventually(()=>finishes===2,"second independently admitted enrollment did not reach Identity");
      await eventually(async()=>await input.isDisabled()&&await input.inputValue()==="","confirmed enrollment was not retained");
      assert.equal(await submit.isDisabled(),true);
      assert.equal(options,2);
    }finally{
      await cdp.send("WebAuthn.removeVirtualAuthenticator",{authenticatorId}).catch(()=>{});
      await cdp.detach().catch(()=>{});
      await page.close();
    }
  },{bootstrap:true});
});
