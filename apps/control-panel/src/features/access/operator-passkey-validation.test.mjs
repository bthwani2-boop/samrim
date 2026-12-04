import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cookieLifetimeSeconds,parseIssuedOperatorToken,parseVerifiedOperatorPrincipal} from './operator-passkey-validation.ts';

const token='A'.repeat(43);
const now=Date.UTC(2026,11,1,21,0,0);
const expiry='2026-12-01T21:10:00Z';
const issued={accessToken:token,sessionExpiresAt:expiry};
const principal=(actorId,sessionExpiresAt=expiry,role='operator')=>({actorId,role,sessionExpiresAt});
test('valid owner identity receipt is preserved including a non-whitespace BOM',t=>{
 t.mock.method(Date,'now',()=>now);
 for(const id of ['operator',String.fromCodePoint(0xFEFF)+'operator',String.fromCodePoint(0x0639).repeat(64)]) assert.deepEqual(parseVerifiedOperatorPrincipal(principal(id),issued),principal(id));
});
test('invalid actor, other role and extra fields are rejected',t=>{
 t.mock.method(Date,'now',()=>now);
 for(const id of ['',' operator','operator ',String.fromCodePoint(0x85)+'operator','a'+String.fromCodePoint(0),'a'+String.fromCharCode(0xD800),String.fromCodePoint(0x0639).repeat(65)]) assert.equal(parseVerifiedOperatorPrincipal(principal(id),issued),null);
 assert.equal(parseVerifiedOperatorPrincipal(principal('operator',expiry,'customer'),issued),null);
 assert.equal(parseVerifiedOperatorPrincipal({...principal('operator'),extra:true},issued),null);
});
test('only canonical opaque 256-bit session credentials are accepted',t=>{
 t.mock.method(Date,'now',()=>now);
 assert.deepEqual(parseIssuedOperatorToken(issued),issued);
 for(const value of [token+'A',token.slice(0,-1),token.slice(0,-1)+'B',' '+token.slice(1)]) assert.equal(parseIssuedOperatorToken({...issued,accessToken:value}),null);
});
test('nonexistent calendar dates and invalid time components are never normalized into sessions',t=>{
 t.mock.method(Date,'now',()=>now);
 const impossible='2026-11-31T21:10:00Z';
 assert.equal(parseIssuedOperatorToken({...issued,sessionExpiresAt:impossible}),null);
 assert.equal(parseVerifiedOperatorPrincipal(principal('operator',impossible),issued),null);
 assert.equal(cookieLifetimeSeconds(impossible,now),0);
 for(const value of ['2026-12-01T24:00:00Z','2026-12-01T21:10:00.1234567890Z','2026-12-01T21:10:00+00:60','not-a-date']) assert.equal(cookieLifetimeSeconds(value,now),0);
});
test('expiry comparison preserves offsets, subsecond precision and role-specific cookie bounds',t=>{
 t.mock.method(Date,'now',()=>now);
 assert.equal(cookieLifetimeSeconds(expiry,now),600);
 assert.equal(cookieLifetimeSeconds('2026-12-01T21:00:00.999999999Z',now),0);
 assert.equal(cookieLifetimeSeconds('2026-12-01T22:00:00Z',now),1800);
 assert.equal(parseIssuedOperatorToken({...issued,sessionExpiresAt:'2026-12-01T21:32:00Z'}),null);
 assert.equal(parseIssuedOperatorToken({...issued,sessionExpiresAt:'2026-12-01T20:59:59Z'}),null);
 assert.ok(parseVerifiedOperatorPrincipal(principal('operator','2026-12-02T00:10:00+03:00'),issued));
 assert.equal(parseVerifiedOperatorPrincipal(principal('operator','2026-12-01T21:10:01Z'),issued),null);
});

test('a session that expires during semantic admission cannot be returned',t=>{
 let calls=0;
 t.mock.method(Date,'now',()=>++calls===1?now:now+600001);
 assert.equal(parseIssuedOperatorToken(issued),null);
});
test('Passkey request and option boundaries preserve the current ceremony restrictions',async()=>{
 const {object,parsePasskeyOptions,parseInitialOperatorOptions,validAssertion,validInitialOperatorPayload}=await import('./operator-passkey-validation.ts');
 const cred={type:'public-key',id:'id',rawId:'id',response:{}};
 const auth={ceremonyId:token,credential:cred};
 const reg={proof:token,...auth};
 assert.equal(validAssertion(auth),true);
 assert.equal(validInitialOperatorPayload({proof:token},false),true);
 assert.equal(validInitialOperatorPayload(reg,true),true);
 for(const item of [null,[],{}, {...auth,extra:1},{...auth,ceremonyId:'short'},{...auth,credential:null},{...auth,credential:[]},{...auth,credential:{...cred,type:'bad'}},{...auth,credential:{...cred,id:''}},{...auth,credential:{...cred,rawId:''}},{...auth,credential:{...cred,response:[]}}]) assert.equal(validAssertion(item),false);
 for(const item of [null,[],{}, {...reg,extra:true},{...reg,proof:'short'},{...reg,ceremonyId:'short'},{...reg,credential:null},{...reg,credential:{...cred,type:'bad'}},{...reg,credential:{...cred,id:''}},{...reg,credential:{...cred,rawId:''}},{...reg,credential:{...cred,response:null}}]) assert.equal(validInitialOperatorPayload(item,true),false);
 assert.equal(object(null),null);assert.equal(object([]),null);assert.equal(object('str'),null);assert.deepEqual(object({a:1}),{a:1});
 const authOptions={ceremonyId:token,options:{publicKey:{challenge:token,rpId:'localhost',userVerification:'required'}}};
 assert.deepEqual(parsePasskeyOptions(authOptions),authOptions);
 for(const item of [null,{}, {...authOptions,ceremonyId:'A'.repeat(44)},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,challenge:'short'}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,challenge:'A'.repeat(1025)}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,challenge:'!'.repeat(43)}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,rpId:'other'}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,userVerification:'preferred'}}}]) assert.equal(parsePasskeyOptions(item),null);
 const key={challenge:token,rp:{id:'localhost'},authenticatorSelection:{userVerification:'required',residentKey:'required'},user:{id:token}};
 const registration={ceremonyId:token,options:{publicKey:key}};
 assert.deepEqual(parseInitialOperatorOptions(registration),registration);
 for(const item of [null,{}, {...registration,ceremonyId:'bad'},{...registration,options:{publicKey:{...key,challenge:'bad'}}},{...registration,options:{publicKey:{...key,rp:{id:'other'}}}},{...registration,options:{publicKey:{...key,authenticatorSelection:{...key.authenticatorSelection,userVerification:'preferred'}}}},{...registration,options:{publicKey:{...key,authenticatorSelection:{...key.authenticatorSelection,residentKey:'preferred'}}}},{...registration,options:{publicKey:{...key,user:{id:'bad'}}}}]) assert.equal(parseInitialOperatorOptions(item),null);
});

test("ceremony admission refuses ambiguous envelopes and noncanonical owner random values", async () => {
 const {parsePasskeyOptions,parseInitialOperatorOptions,validAssertion,validInitialOperatorPayload}=await import('./operator-passkey-validation.ts');
 const alias=token.slice(0,-1)+'B';
 const auth={ceremonyId:token,options:{publicKey:{challenge:token,rpId:'localhost',userVerification:'required'}}};
 const key={challenge:token,rp:{id:'localhost'},authenticatorSelection:{userVerification:'required',residentKey:'required'},user:{id:token}};
 const registration={ceremonyId:token,options:{publicKey:key}};
 for (const candidate of [{...auth,extra:true},{...auth,ceremonyId:alias},{...auth,options:{publicKey:{...auth.options.publicKey,challenge:alias}}},{...auth,options:{publicKey:{...auth.options.publicKey,challenge:'A'.repeat(45)}}}]) assert.equal(parsePasskeyOptions(candidate),null);
 for (const candidate of [{...registration,extra:true},{...registration,ceremonyId:alias},{...registration,options:{publicKey:{...key,challenge:alias}}},{...registration,options:{publicKey:{...key,user:{id:alias}}}}]) assert.equal(parseInitialOperatorOptions(candidate),null);
 const credential={type:'public-key',id:'id',rawId:'id',response:{}};
 assert.equal(validAssertion({ceremonyId:alias,credential}),false);
 assert.equal(validInitialOperatorPayload({proof:alias},false),false);
 assert.equal(validInitialOperatorPayload({proof:token,ceremonyId:alias,credential},true),false);
});

test("browser passkey receipts require exact status, shape, privacy and JSON representation", async () => {
 const {readOperatorPasskeyReply,classifyPasskeyReceipt}=await import('./operator-passkey-validation.ts');
 const headers={"Content-Type":"application/json","Cache-Control":"private, no-store, max-age=0"};
 const read=(raw,status,extra={})=>readOperatorPasskeyReply(new Response(raw,{status,headers:{...headers,...extra}}),AbortSignal.timeout(2000),performance.now()+2000);
 for (const [outcome,status] of [["registered",201],["recovered",200],["authenticated",200]]) {
  assert.equal(classifyPasskeyReceipt(await read(JSON.stringify({[outcome]:true}),status),outcome),"confirmed");
  assert.equal(classifyPasskeyReceipt(await read(JSON.stringify({[outcome]:true,extra:true}),status),outcome),"unknown");
  assert.equal(classifyPasskeyReceipt(await read(JSON.stringify({[outcome]:true}),202),outcome),"unknown");
  assert.equal(classifyPasskeyReceipt(await read('{"code":"INVALID_REQUEST"}',400),outcome),"rejected");
  assert.equal(classifyPasskeyReceipt(await read('{"code":"UNAUTHORIZED"}',401),outcome),"rejected");
  assert.equal(classifyPasskeyReceipt(await read('{"code":"OTHER"}',400),outcome),"unknown");
  assert.equal(classifyPasskeyReceipt(await read('{"code":"UNAUTHORIZED","extra":true}',401),outcome),"unknown");
 }
 await assert.rejects(read('{"registered":false,"registered":true}',201));
 await assert.rejects(read('{"registered":true}',201,{"Cache-Control":"public"}));
 await assert.rejects(read('{"registered":true}',201,{"Content-Type":"text/html"}));
 await assert.rejects(read(JSON.stringify({registered:true,extra:"x".repeat(65536)}),201));
 await assert.rejects(readOperatorPasskeyReply(new Response('{"registered":true}',{status:201,headers}),AbortSignal.abort(),performance.now()+2000));
 await assert.rejects(readOperatorPasskeyReply(new Response('{"registered":true}',{status:201,headers}),AbortSignal.timeout(2000),performance.now()-1));
});

test("browser passkey option admission rejects extra ceremony envelope members", async () => {
 const {parsePasskeyOptions,parseInitialOperatorOptions}=await import('./operator-passkey-validation.ts');
 const auth={ceremonyId:token,options:{publicKey:{challenge:token,rpId:"localhost",userVerification:"required"},extra:true}};
 const registration={ceremonyId:token,options:{publicKey:{challenge:token,rp:{id:"localhost"},authenticatorSelection:{userVerification:"required",residentKey:"required"},user:{id:token}},extra:true}};
 assert.equal(parsePasskeyOptions(auth),null);
 assert.equal(parseInitialOperatorOptions(registration),null);
});
