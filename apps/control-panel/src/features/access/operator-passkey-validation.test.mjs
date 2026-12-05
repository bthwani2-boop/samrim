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
