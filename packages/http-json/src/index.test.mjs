import assert from "node:assert/strict";
import { test } from "node:test";
import { captureJsonArray, captureJsonRecord, createHttpDeadline, createMonotonicClock, decodeHTTPText, discardResponse, parseExplicitHttpOrigin, parseJSONDocument, readBoundedBody } from "./index.ts";

const headers = new Headers({"Content-Type":"application/json"});
const encoder = new TextEncoder();
// Exercise the original bounded body engine; rejection remains observable.
const readJSON = (message, { direction, signal, maxBytes, timeoutMs }) =>
  readBoundedBody(message, { mode: "json", signal, maxBytes, timeoutMs, allowEncoded: direction === "response" },
    bytes => parseJSONDocument(decodeHTTPText(bytes)));
const read = (body, signal = new AbortController().signal, metadata = headers, limit = 8192) =>
  readJSON({headers:metadata,body},{direction:"response",signal,maxBytes:limit,timeoutMs:2000});

test("reject an already cancelled buffered response without exposing its payload", async () => {
  const c = new AbortController();
  c.abort();
  let cancelled = 0;
  const stream = new ReadableStream({start(s){s.enqueue(encoder.encode('{"actorId":"old"}'));},cancel(){cancelled++;}});
  await assert.rejects(read(stream,c.signal), Error);
  assert.equal(cancelled,1);
  assert.equal(stream.locked,false);
});

test("cancel unadmitted response without consuming it", async () => {
  for (const metadata of [new Headers({"Content-Type":"text/plain"}),new Headers({"Content-Type":"application/json","Content-Length":""}),new Headers({"Content-Type":"application/json","Content-Length":"99999"}),new Headers({"Content-Type":"application/json","Content-Length":"oops"})]) {
    let cancelled=0;
    const stream=new ReadableStream({cancel(){cancelled++;}});
    await assert.rejects(read(stream,undefined,metadata), Error);
    assert.equal(cancelled,1);
    assert.equal(stream.locked,false);
  }
});

test("locked and absent bodies fail closed without stealing the reader",async()=>{
  await assert.rejects(read(null), Error);
  const stream=new ReadableStream({});
  const reader=stream.getReader();
  try {await assert.rejects(read(stream), Error);assert.equal(stream.locked,true);}
  finally {await reader.cancel();reader.releaseLock();}
});

test("native disturbed Request and Response bodies never admit a suffix as a complete representation", async () => {
  for (const [mode, suffix, media] of [
    ["json", '{"ok":true}', "application/json"],
    ["empty", "", null],
  ]) {
    for (const kind of ["request", "response"]) {
      let cancelled = 0;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("discarded-prefix"));
          if (suffix) controller.enqueue(encoder.encode(suffix));
          controller.close();
        },
        cancel() { cancelled++; },
      });
      const metadata = media ? { "Content-Type": media } : {};
      const message = kind === "request"
        ? new Request("http://127.0.0.1/", { method: "POST", headers: metadata, body: stream, duplex: "half" })
        : new Response(stream, { headers: metadata });
      const previous = message.body.getReader();
      assert.equal(new TextDecoder().decode((await previous.read()).value), "discarded-prefix");
      previous.releaseLock();
      assert.equal(message.bodyUsed, true);
      assert.equal(message.body.locked, false);
      let projected = false;
      await assert.rejects(readBoundedBody(message, {
        mode, maxBytes: mode === "empty" ? 0 : 64, timeoutMs: 1000,
      }, bytes => { projected = true; return bytes; }), { kind: "stream" });
      assert.equal(projected, false);
      assert.equal(cancelled, 0);
      assert.equal(message.body.locked, false);
      const remaining = message.body.getReader();
      try {
        const result = await remaining.read();
        if (suffix) assert.equal(new TextDecoder().decode(result.value), suffix);
        else assert.equal(result.done, true);
      } finally { remaining.releaseLock(); }
    }
  }
});

test("header admission cannot transfer an already disturbed native stream to the decoder", async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("prefix"));
      controller.enqueue(encoder.encode('{"ok":true}'));
      controller.close();
    },
  }), { headers });
  let priorRead;
  let projected = false;
  await assert.rejects(readBoundedBody(response, {
    mode: "json", maxBytes: 64, timeoutMs: 1000,
    admitHeaders() {
      const previous = response.body.getReader();
      priorRead = previous.read();
      previous.releaseLock();
    },
  }, bytes => { projected = true; return bytes; }), { kind: "stream" });
  assert.equal(projected, false);
  assert.equal(new TextDecoder().decode((await priorRead).value), "prefix");
  assert.equal(response.bodyUsed, true);
  assert.equal(response.body.locked, false);
  const remaining = response.body.getReader();
  try { assert.equal(new TextDecoder().decode((await remaining.read()).value), '{"ok":true}'); }
  finally { remaining.releaseLock(); }
});

test("valid split UTF-8 JSON and exact limit are accepted",async()=>{
  const bytes=encoder.encode('{"name":"صنعاء"}');
  const stream=new ReadableStream({start(s){s.enqueue(bytes.subarray(0,10));s.enqueue(bytes.subarray(10));s.close();}});
  assert.deepEqual(await read(stream,undefined,headers,bytes.length),{name:"صنعاء"});
  assert.equal(stream.locked,false);
});

test("invalid JSON, UTF-8 and actual oversized payload are rejected",async()=>{
  for(const bytes of [encoder.encode("{"),Uint8Array.of(255),encoder.encode('{"long":"12345"}')]){
    const stream=new ReadableStream({start(s){s.enqueue(bytes);s.close();}});
    await assert.rejects(read(stream,undefined,headers,8), Error);
    assert.equal(stream.locked,false);
  }
});

test("abort during pending read settles and releases ownership",async()=>{
  const c=new AbortController();
  let cancel=0;
  const stream=new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancel++;}});
  const pending=read(stream,c.signal);
  c.abort();
  await assert.rejects(pending, Error);
  assert.equal(cancel,1);
  assert.equal(stream.locked,false);
});

test("absolute body deadline cancels stalled stream and a subsequent valid read works",async()=>{
  let cancel=0;
  const stream=new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancel++;}});
  const hold=setTimeout(()=>{},3000);
  try {await assert.rejects(read(stream), Error);}
  finally {clearTimeout(hold);}
  assert.equal(cancel,1);
  assert.equal(stream.locked,false);
  assert.deepEqual(await read(new Response('{"ok":true}').body),{ok:true});
});


test("missing media type and rejected cleanup do not admit a response",async()=>{
  const stream=new ReadableStream({cancel(){throw new Error("synthetic cancel failure");}});
  await assert.rejects(read(stream,undefined,new Headers()), Error);
  assert.equal(stream.locked,false);
});

test("stream failure and failed overflow cleanup fail closed",async()=>{
  const errored=new ReadableStream({start(s){s.error(new Error("synthetic read failure"));}});
  await assert.rejects(read(errored), Error);
  assert.equal(errored.locked,false);
  const large=new ReadableStream({start(s){s.enqueue(encoder.encode('{"large":true}'));},cancel(){throw new Error("synthetic cleanup failure");}});
  await assert.rejects(read(large,undefined,headers,8), Error);
  assert.equal(large.locked,false);
});

test("valid advertised length and JSON charset are admitted",async()=>{
  const stream=new Response('{"ok":true}').body;
  assert.deepEqual(await read(stream,undefined,new Headers({"Content-Type":"application/json; charset=utf-8","Content-Length":"11"}),11),{ok:true});
});

test("synchronous adapter cleanup failure preserves rejected body admission", async () => {
  const body = { locked: false, cancel() { throw new Error("synthetic synchronous cancel failure"); } };
  await assert.rejects(read(body,undefined,new Headers()), Error);
});
test("unread response disposal never waits, steals a reader or changes a rejection", async () => {
  let cancelled = 0;
  const pending = new Response(new ReadableStream({cancel() { cancelled++; return new Promise(() => {}); }}));
  assert.equal(discardResponse(pending), undefined);
  assert.equal(cancelled, 1);
  const locked = new Response(new ReadableStream({cancel() { assert.fail("locked body"); }}));
  const reader = locked.body.getReader();
  try { assert.equal(discardResponse(locked), undefined); assert.equal(locked.body.locked, true); }
  finally { reader.releaseLock(); }
  for (const reply of [
    {get body() { throw new Error("adapter accessor"); }},
    {bodyUsed:false,body:{locked:false,cancel(){throw new Error("sync");}}},
    {bodyUsed:false,body:{locked:false,cancel(){return Promise.reject(new Error("async"));}}},
    {bodyUsed:true,body:{locked:false,cancel(){assert.fail("consumed body");}}},
  ]) assert.equal(discardResponse(reply), undefined);
  await new Promise(resolve => setImmediate(resolve));
});

test("unencoded JSON requires exact declared UTF-8 bytes and unambiguous framing", async () => {
  const payload = '{"name":"صنعاء"}';
  const bytes = encoder.encode(payload);
  for (const extra of [
    {"Content-Length":"0"},
    {"Content-Length":String(payload.length)},
    {"Content-Length":String(bytes.length+1)},
    {"Content-Length":String(bytes.length),"Transfer-Encoding":"chunked"},
    {"Transfer-Encoding":"gzip, chunked"},
  ]) {
    const response = new Response(payload,{headers:{"Content-Type":"application/json",...extra}});
    await assert.rejects(read(response.body,undefined,response.headers), Error, JSON.stringify(extra));
    assert.equal(response.body.locked,false);
  }
  for (const extra of [{"Content-Length":String(bytes.length)},{"Transfer-Encoding":"chunked"},{}]) {
    const response = new Response(payload,{headers:{"Content-Type":"application/json",...extra}});
    assert.deepEqual(await read(response.body,undefined,response.headers),{name:"صنعاء"});
  }
});

test("decoded browser compression retains the decoded byte ceiling without equating wire length", async () => {
  const payload='{"ok":true}';
  const metadata=new Headers({"Content-Type":"application/json","Content-Encoding":"gzip","Content-Length":"25"});
  assert.deepEqual(await read(new Response(payload).body,undefined,metadata,32),{ok:true});
  await assert.rejects(read(new Response('{"long":"'+ "x".repeat(40)+'"}').body,undefined,metadata,32), Error);
  const unknown=new Headers({"Content-Type":"application/json","Content-Encoding":"unknown"});
  await assert.rejects(read(new Response(payload).body,undefined,unknown), Error);
});

test("failed metadata and reader acquisition dispose only the unowned body", async () => {
  for (const failure of ["headers","acquire"]) {
    let cancel=0;
    const stream={
      locked:false,
      getReader(){throw new Error("reader acquisition");},
      cancel(){cancel++;return Promise.resolve();},
    };
    const message={body:stream,signal:new AbortController().signal,
      get headers(){if(failure==="headers")throw new Error("headers");return headers;}};
    await assert.rejects(readJSON(message,{direction:"response",signal:message.signal,maxBytes:8192,timeoutMs:2000}), Error);
    assert.equal(cancel,1,failure);
  }
});

test("invalid bounds and non-byte chunks are rejected without leaving the reader locked", async () => {
  for (const limit of [0,-1,NaN,1.5,Infinity]) {
    let cancel=0;
    const stream=new ReadableStream({cancel(){cancel++;}});
    await assert.rejects(read(stream,undefined,headers,limit), Error);
    assert.equal(cancel,1);
  }
  const stream=new ReadableStream({start(s){s.enqueue([123,125]);s.close();}});
  await assert.rejects(read(stream), Error);
  assert.equal(stream.locked,false);
});

test("inbound Request rejects compressed bodies rather than treating wire bytes as decoded", async () => {
  const payload='{"ok":true}';
  const encoded = new Request("http://127.0.0.1/api/customer-auth", {
    method:"POST", headers:{"Content-Type":"application/json","Content-Encoding":"gzip"}, body:payload,
  });
  await assert.rejects(readJSON(encoded,{direction:"request",signal:encoded.signal,maxBytes:8192,timeoutMs:2000}), Error);
  const plain = new Request("http://127.0.0.1/api/customer-auth", {
    method:"POST", headers:{"Content-Type":"application/json","Content-Length":String(encoder.encode(payload).length)},body:payload,
  });
  assert.deepEqual(await readJSON(plain,{direction:"request",signal:plain.signal,maxBytes:8192,timeoutMs:2000}),{ok:true});
});

test("actual loopback Fetch decodes gzip and retains wire length without bypassing the body bound", async () => {
  const {createServer}=await import("node:http");
  const {gzipSync}=await import("node:zlib");
  const payload='{"name":"صنعاء"}';
  const compressed=gzipSync(payload);
  const server=createServer((_req,res)=>{
    res.writeHead(200,{"Content-Type":"application/json","Content-Encoding":"gzip","Content-Length":compressed.length});
    res.end(compressed);
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  try{
    const url="http://127.0.0.1:"+server.address().port;
    const reply=await fetch(url);
    assert.equal(reply.headers.get("Content-Length"),String(compressed.length));
    assert.deepEqual(await read(reply.body,undefined,reply.headers,encoder.encode(payload).length),{name:"صنعاء"});
    const tooSmall=await fetch(url);
    await assert.rejects(read(tooSmall.body,undefined,tooSmall.headers,8), Error);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test("encoded response metadata still requires valid framing; identity uses exact bytes", async () => {
  for (const length of ["0", "1, 1", "9007199254740993", ""]) {
    const reply = new Response('{"ok":true}', {headers: {"Content-Type":"application/json", "Content-Encoding":"gzip", "Content-Length":length}});
    await assert.rejects(read(reply.body, undefined, reply.headers, 11), Error);
    assert.equal(reply.body.locked, false);
  }
  const reply = new Response('{"ok":true}', {headers: {"Content-Type":"Application/JSON; charset=UTF-8", "Content-Encoding":"Identity", "Content-Length":"11"}});
  assert.deepEqual(await read(reply.body, undefined, reply.headers, 11), {ok:true});
  const compressed = new Response('{"ok":true}', {headers: {"Content-Type":"application/json", "Content-Encoding":"GZIP"}});
  assert.deepEqual(await read(compressed.body, undefined, compressed.headers, 11), {ok:true});
});

test("both HTTP directions reject duplicate decoded member names, including nested and escaped names", async () => {
  for (const direction of ["request", "response"]) {
    for (const payload of [
      '{"actorId":"first","actorId":"second"}',
      '{"actorId":"first","actor\\u0049d":"second"}',
      '{"nested":{"x":1,"x":2}}',
      '{"items":[{"x":1,"\\u0078":2}]}',
      '{"__proto__":1,"__proto__":2}',
      '\ufeff{"ok":true}',
    ]) {
      const message = direction === "request"
        ? new Request("http://127.0.0.1/api", { method: "POST", headers, body: payload })
        : new Response(payload, { headers });
      await assert.rejects(readJSON(message, { direction, signal: AbortSignal.timeout(1000), maxBytes: 8192, timeoutMs: 1000 }), Error, payload);
      assert.equal(message.body.locked, false);
    }
    for (const payload of [
      '{"items":[{"x":1},{"x":2}]}',
      '{"latitude":15.3694,"longitude":44.191}',
      '{"quoted":"{\\"x\\":1,\\"x\\":2}","x":1}',
      '{"a":1,"nested":{"a":2}}',
      '["a",{"a":1},true,null]',
    ]) {
      const message = direction === "request"
        ? new Request("http://127.0.0.1/api", { method: "POST", headers, body: payload })
        : new Response(payload, { headers });
      assert.deepEqual(await readJSON(message, { direction, signal: AbortSignal.timeout(1000), maxBytes: 8192, timeoutMs: 1000 }), JSON.parse(payload));
    }
  }
});

test("reject invalid deadlines, ambiguous media metadata and unsupported framing in both directions", async () => {
  for (const timeoutMs of [0, -1, 1.5, Infinity, NaN, 2147483648]) {
    const reply = new Response('{"a":1}', { headers });
    await assert.rejects(readJSON(reply, { direction: "response", signal: AbortSignal.timeout(1000), maxBytes: 64, timeoutMs }), Error);
    assert.equal(reply.body.locked, false);
  }
  for (const direction of ["request", "response"]) {
    for (const metadata of [
      {"Content-Type":"application/json; charset=latin1"},
      {"Content-Type":"application/json; charset=utf-8; charset=utf-8"},
      {"Content-Type":"application/json, application/json"},
      {"Content-Type":"application/json","Content-Length":"7, 7"},
      {"Content-Type":"application/json","Content-Length":"9007199254740993"},
    ]) {
      const reply = new Response('{"a":1}', { headers: metadata });
      await assert.rejects(readJSON(reply, { direction, signal: AbortSignal.timeout(1000), maxBytes: 64, timeoutMs: 1000 }), Error);
      assert.equal(reply.body.locked, false);
    }
  }
  const chunked = new Request("http://127.0.0.1/api", { method: "POST", headers: {"Content-Type":"Application/JSON; charset=\"UTF-8\"","Transfer-Encoding":"chunked"}, body: '{"a":1}' });
  assert.deepEqual(await readJSON(chunked,{direction:"request",signal:chunked.signal,maxBytes:64,timeoutMs:1000}),{a:1});
});

test("projection retains exact wire bytes and propagates policy rejection", async () => {
  const expected = '{"error":"UNAUTHORIZED"}';
  for (const payload of [expected, ' { "error":"UNAUTHORIZED" } ', '{"error":"FORBIDDEN"}', '\ufeff'+expected]) {
    const reply = new Response(payload, {headers});
    const receipt = readBoundedBody(reply, {mode:"json",signal:AbortSignal.timeout(1000),maxBytes:256,timeoutMs:1000}, bytes => {
      const text = decodeHTTPText(bytes);
      if (text !== expected) throw new Error("Unexpected receipt");
      return parseJSONDocument(text);
    });
    if (payload === expected) assert.deepEqual(await receipt, {error:"UNAUTHORIZED"});
    else await assert.rejects(receipt, Error);
    assert.equal(reply.body.locked, false);
  }
  const consumed = new Response('{"a":1}');
  await consumed.text();
  discardResponse(consumed);
  discardResponse(new Response(null));
});

test("a completed read preserves its result when adapter lock release fails", async () => {
  let reads = 0;
  let releases = 0;
  const body = { locked: false, getReader() { return {
    async read() { return reads++ === 0 ? { done: false, value: encoder.encode('{"ok":true}') } : { done: true }; },
    async cancel() { assert.fail("completed reader must not be cancelled"); },
    releaseLock() { releases++; throw new Error("adapter release failure"); },
  }; } };
  assert.deepEqual(await read(body), { ok: true });
  assert.equal(releases, 1);
});

test("a streamed request respects declared UTF-8 octets and the caller deadline even when cancellation stalls", async () => {
  const bytes = encoder.encode('{"name":"صنعاء"}');
  const body = new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 10)); c.enqueue(bytes.subarray(10)); c.close(); } });
  const incoming = new Request("http://127.0.0.1", {
    method: "POST", duplex: "half", body,
    headers: { "Content-Type": "Application/JSON; charset=utf-8", "Content-Length": String(bytes.length), "Content-Encoding": "identity" },
  });
  assert.deepEqual(await readJSON(incoming, { direction: "request", signal: incoming.signal, maxBytes: bytes.length, timeoutMs: 1000 }), { name: "صنعاء" });
  assert.equal(body.locked, false);
  let cancelled = 0;
  const stalled = new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { cancelled++; return new Promise(() => {}); } });
  const request = new Request("http://127.0.0.1", { method: "POST", duplex: "half", body: stalled, headers });
  const keepAlive = setTimeout(() => {}, 300);
  try {
    await assert.rejects(readJSON(request, { direction: "request", signal: request.signal, maxBytes: 64, timeoutMs: 25 }), Error);
    assert.equal(cancelled, 1);
    assert.equal(stalled.locked, false);
  } finally { clearTimeout(keepAlive); }
});

test("numeric wire admission rejects unsafe and rounded integral values before any domain validator", async () => {
  const invalid = ["9007199254740992","9007199254740991.1","1e-9999","-1e-9999","1.00000000000000001","-0.0000000000000000000000000000000000001e-999","1e9999","-1e9999","0.99999999999999999"];
  const valid = ["0","-0","0e9999","1.0","10e-1","1.20e1","9007199254740991","90071992547409910e-1","-9007199254740991","15.3694","44.191","1e-300","-0.125","5e-324"];
  for (const direction of ["request", "response"]) {
    for (const number of [...invalid, ...valid]) {
      const payload = '{"nested":[{"version":'+number+'}],"text":"1e9999"}';
      const message = direction === "request"
        ? new Request("http://127.0.0.1", {method:"POST",headers,body:payload})
        : new Response(payload,{headers});
      const result = readJSON(message,{direction,signal:AbortSignal.timeout(1000),maxBytes:8192,timeoutMs:1000});
      if (invalid.includes(number)) await assert.rejects(result, Error, number);
      else assert.deepEqual(await result, JSON.parse(payload), number);
      assert.equal(message.body.locked,false);
    }
  }
});

test("both HTTP directions reject lone escaped surrogates in every JSON string position", async () => {
  const invalid = [
      "{\"name\":\"\\ud800\"}",
      "{\"name\":\"\\udfff\"}",
      "{\"\\ud800\":\"name\"}",
      "{\"\\udfff\":\"name\"}",
      "{\"nested\":[{\"label\":\"x\\ud83dy\"}]}",
      "[\"\\ude00\\ud83d\"]",
      "{\"name\":\"\\ud83d\\u0041\"}",
      "{\"name\":\"\\ud83d\\ud83d\\ude00\"}",
      "\"\\ud800\""
  ];
  const valid = [
      "{\"name\":\"\\ud83d\\ude00\",\"text\":\"صنعاء\"}",
      "{\"\\ud83d\\ude00\":\"value\"}",
      "[\"\\ud800\\udc00\",\"\\udbff\\udfff\"]",
      "{\"name\":\"\\\\ud800\",\"number\":1.0}",
      "\"\\ud83d\\ude00\""
  ];
  for (const direction of ["request", "response"]) {
    for (const payload of [...invalid, ...valid]) {
      const message = direction === "request"
        ? new Request("http://127.0.0.1/api", { method: "POST", headers, body: payload })
        : new Response(payload, { headers });
      const result = readJSON(message, {
        direction, signal: AbortSignal.timeout(1000), maxBytes: 8192, timeoutMs: 1000,
      });
      if (invalid.includes(payload)) await assert.rejects(result, Error, payload);
      else assert.deepEqual(await result, JSON.parse(payload), payload);
      assert.equal(message.body.locked, false);
    }
  }
});

test("absolute JSON admission deadline rejects late complete and empty-chunk streams in both directions", async t => {
  for (const direction of ["request", "response"]) {
    for (const mode of ["late payload", "empty chunks"]) {
      await t.test(direction + " " + mode, async () => {
        let pulls = 0;
        let cancels = 0;
        const stream = new ReadableStream({
          pull(controller) {
            pulls++;
            if (mode === "late payload" || pulls <= 10) {
              const start = performance.now();
              while (performance.now() - start < (mode === "late payload" ? 35 : 4)) {
                // A ready producer can consume elapsed time before timer callbacks run.
              }
            }
            if (mode === "empty chunks" && pulls <= 10) controller.enqueue(new Uint8Array(0));
            else if (pulls === 1 || mode === "empty chunks" && pulls === 11) controller.enqueue(encoder.encode("{}"));
            else controller.close();
          },
          cancel() { cancels++; },
        }, { highWaterMark: 0 });
        const message = direction === "request"
          ? new Request("http://127.0.0.1/api", { method: "POST", body: stream, duplex: "half", headers })
          : new Response(stream, { headers });
        await assert.rejects(readJSON(message, {
          direction, signal: new AbortController().signal, maxBytes: 32, timeoutMs: 5,
        }), Error);
        assert.equal(cancels, 1);
        assert.equal(stream.locked, false);
      });
    }
  }
});

test("the JSON deadline includes metadata admission and reader acquisition", async () => {
  const delay = () => {
    const start = performance.now();
    while (performance.now() - start < 15) {
      // Adapter overhead must not reset the monotonic request budget.
    }
  };
  for (const phase of ["metadata", "reader"]) {
    let reads = 0;
    let acquires = 0;
    let cancels = 0;
    let releases = 0;
    const body = {
      locked: false,
      async cancel() { cancels++; },
      getReader() {
        acquires++;
        delay();
        return {
          async read() { reads++; return { done: true }; },
          async cancel() { cancels++; },
          releaseLock() { releases++; },
        };
      },
    };
    const message = { body, get headers() { if (phase === "metadata") delay(); return headers; } };
    await assert.rejects(readJSON(message, {
      direction: "request", signal: new AbortController().signal, maxBytes: 32, timeoutMs: 5,
    }), Error);
    assert.equal(reads, 0);
    assert.equal(cancels, 1);
    assert.equal(acquires, phase === "metadata" ? 0 : 1);
    assert.equal(releases, acquires);
  }
});

test("JSON admission rejects every nonprimitive text before coercion or wire inspection", () => {
  let conversions = 0;
  const ambiguous = '{"id":1,"id":2}';
  const object = { toString() { conversions++; return ambiguous; } };
  const custom = { [Symbol.toPrimitive]() { conversions++; return ambiguous; } };
  for (const input of [undefined, null, true, false, 1, 1n, Symbol(), [], {}, new String(ambiguous), object, custom]) {
    assert.throws(() => parseJSONDocument(input, "integer"), /Invalid JSON text/);
  }
  assert.equal(conversions, 0);
  assert.throws(() => parseJSONDocument(ambiguous, "integer"), /Ambiguous JSON member/);
  assert.deepEqual(parseJSONDocument('{"id":1}', "integer"), { id: 1 });
});

test("JSON admission rejects unknown numeric policies and resolver results without widening the wire domain", () => {
  for (const policy of [null, false, "", "unknown", {}, new String("integer")]) {
    for (const text of ["1", '"text"', "{}"]) {
      assert.throws(() => parseJSONDocument(text, policy), /Invalid JSON number policy/);
    }
  }
  for (const result of [undefined, null, false, "unknown", new String("finite"), {}]) {
    assert.throws(() => parseJSONDocument('{"version":1}', () => result), /Invalid JSON number policy/);
  }
  assert.deepEqual(parseJSONDocument("1"), 1);
  assert.deepEqual(parseJSONDocument("1.5", "decimal"), 1.5);
  assert.deepEqual(parseJSONDocument("9007199254740992", () => "finite"), 9007199254740992);
});

test("integer-only wire profile preserves exact integers and rejects all fractional tokens", () => {
  assert.deepEqual(parseJSONDocument('{"values":[2.0,20e-1,0.02E+2,-2,0]}', "integer"), { values: [2,2,2,-2,0] });
  for (const raw of ['1.25','{"nested":[0.5]}','2.00000000000000001','1e-400','9007199254740992']) {
    assert.throws(() => parseJSONDocument(raw, "integer"), /Invalid JSON wire number/);
  }
  assert.deepEqual(parseJSONDocument('{"latitude":15.35}'), {latitude:15.35});
});

test("wire number policy distinguishes decoded member and enclosing object names", () => {
  const policy = (member, parent) => member === "latitude" || member === "longitude" ||
    (member === "distanceMetres" && parent === "evidence") ? "finite" : "integer";
  const raw = '{"latitude":15.3694,"evidence":{"distanceMetres":125.625},"distanceFeeEstimate":{"distanceMetres":126},"version":2}';
  assert.deepEqual(parseJSONDocument(raw, policy), JSON.parse(raw));
  assert.deepEqual(parseJSONDocument('{"\\u0065vidence":{"distanceMetres":1.00000000000000001}}', policy), {evidence:{distanceMetres:1}});
  for (const raw of ['{"version":1.25}','{"distanceFeeEstimate":{"distanceMetres":126.00000000000000001}}','{"evidence":[{"distanceMetres":1.25}]}','{"latitude":[1.25]}','{"evidence":{"distanceMetres":1e9999}}']) {
    assert.throws(() => parseJSONDocument(raw, policy), /Invalid JSON wire number/);
  }
});

test("one body reader preserves independent representation and encoded-wire policies", async () => {
  const json = { mode: "json", maxBytes: 32, timeoutMs: 1000 };
  const compressed = () => new Response("{}", { headers: { ...Object.fromEntries(headers), "Content-Encoding": "gzip", "Content-Length": "64" } });
  const parse = bytes => parseJSONDocument(decodeHTTPText(bytes));
  assert.deepEqual(await readBoundedBody(compressed(), { ...json, allowEncoded: true }, parse), {});
  await assert.rejects(readBoundedBody(compressed(), { ...json, allowEncoded: true, boundEncoded: true }, parse), { kind: "bounds" });
  await assert.rejects(readBoundedBody(compressed(), json, parse), { kind: "framing" });
  assert.equal(await readBoundedBody(new Response(null), { ...json, mode: "empty", maxBytes: 0 }, bytes => bytes.length), 0);
  const emptyChunk = () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(0)); c.close(); } }));
  assert.equal(await readBoundedBody(new Response(new ReadableStream({ start(c) { c.close(); } })), { ...json, mode: "empty", maxBytes: 0 }, bytes => bytes.length), 0);
  await assert.rejects(readBoundedBody(emptyChunk(), { ...json, mode: "empty", maxBytes: 0 }, bytes => bytes.length), { kind: "stream" });
  assert.equal(await readBoundedBody(emptyChunk(), { ...json, mode: "empty", maxBytes: 0, allowEmptyChunks: true }, bytes => bytes.length), 0);
});

test("only admitted JSON and empty representations can acquire or project bodies", async () => {
  for (const mode of ["form", "unexpected", undefined, null, {}, 0]) {
    for (const contentType of ["application/json", "application/x-www-form-urlencoded", "text/plain"]) {
      let reads = 0, cancels = 0, headerAdmissions = 0;
      const body = new ReadableStream({
        pull(controller) { reads++; controller.enqueue(encoder.encode("{}")); controller.close(); },
        cancel() { cancels++; },
      }, { highWaterMark: 0 });
      const message = new Response(body, { headers: { "Content-Type": contentType } });
      await assert.rejects(readBoundedBody(message, {
        mode, maxBytes: 32, timeoutMs: 1000,
        admitHeaders() { headerAdmissions++; },
      }, () => assert.fail("Unsupported representation reached projection")), {kind:"media"});
      assert.deepEqual({reads,cancels,headerAdmissions,locked:body.locked},{reads:0,cancels:1,headerAdmissions:0,locked:false});
    }
    await assert.rejects(readBoundedBody(new Response(null), {
      mode, maxBytes: 0, timeoutMs: 1000,
    }, () => assert.fail("Unsupported empty representation")), {kind:"media"});
  }
});

test("body reader cancels only the original unacquired stream, not a substituted accessor", async () => {
  let original = 0, substitute = 0, reads = 0;
  const first = { locked: false, async cancel() { original++; } };
  const second = { locked: false, async cancel() { substitute++; } };
  const message = { get body() { return reads++ === 0 ? first : second; }, headers: new Headers() };
  await assert.rejects(readBoundedBody(message, { mode: "json", maxBytes: 32, timeoutMs: 1000 }, decodeHTTPText), { kind: "media" });
  assert.deepEqual({ original, substitute, reads }, { original: 1, substitute: 0, reads: 1 });
});

test("body admission requires a finite explicit monotonic expiry before acquiring or projecting data", async () => {
  for (const expiresAt of [NaN, Infinity, -Infinity, null, "1000"]) {
    let pulls = 0;
    let cancels = 0;
    const body = new ReadableStream({
      pull() { pulls++; },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    await assert.rejects(readBoundedBody({ headers, body }, {
      mode: "json", maxBytes: 32, timeoutMs: 1000, deadline: createHttpDeadline(1000, expiresAt),
    }, () => assert.fail("invalid lifetime must never project")), { kind: "bounds" });
    assert.deepEqual({ pulls, cancels, locked: body.locked }, { pulls: 0, cancels: 1, locked: false });
    await assert.rejects(readBoundedBody(new Response(null), {
      mode: "empty", maxBytes: 0, timeoutMs: 1000, deadline: createHttpDeadline(1000, expiresAt),
    }, () => assert.fail("invalid lifetime must never project")), { kind: "bounds" });
  }
});

test("an optional finite fractional expiry is admitted and an elapsed expiry is rejected", async t => {
  let now = 10;
  t.mock.method(performance, "now", () => now);
  for (const mode of ["json", "empty"]) {
    const make = () => mode === "json" ? new Response("{}", { headers }) : new Response(null);
    const options = { mode, maxBytes: mode === "json" ? 32 : 0, timeoutMs: 1000 };
    const expected = mode === "json" ? "{}" : "";
    assert.equal(await readBoundedBody(make(), options, decodeHTTPText), expected);
    assert.equal(await readBoundedBody(make(), { ...options, deadline: createHttpDeadline(1000, 20.5) }, decodeHTTPText), expected);
    now = 20.5;
    await assert.rejects(readBoundedBody(make(), { ...options, deadline: createHttpDeadline(1000, 20.5) }, decodeHTTPText), { kind: "deadline" });
    now = 10;
  }
});

test("body projection is within the original absolute lifetime, not a new deadline", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const message = new Response("{}", { headers });
  await assert.rejects(readBoundedBody(message, { mode: "json", maxBytes: 32, timeoutMs: 1000, deadline: createHttpDeadline(1000, 50) }, bytes => {
    now = 50;
    return decodeHTTPText(bytes);
  }), { kind: "deadline" });
  assert.equal(message.body.locked, false);
});

test("forward-only wire admission preserves escaped strings, nested names and exact number boundaries", () => {
  const text = '\\"{}[]:,-0123eE+\t\n\r😀'.repeat(1024);
  const document = { text, nested: [{ text, count: 42 }, [true, false, null, -2]], evidence: { distanceMetres: 1.25 }, version: 3 };
  const raw = JSON.stringify(document);
  const visited = [];
  const policy = (member, parent) => {
    visited.push([member, parent]);
    return member === "distanceMetres" && parent === "evidence" ? "finite" : "integer";
  };
  assert.deepEqual(parseJSONDocument(raw, policy), document);
  assert.deepEqual(visited, [["count", undefined], [undefined, undefined], ["distanceMetres", "evidence"], ["version", undefined]]);
  for (const input of [JSON.stringify(text), "null", "true", "false", "  -2.0e+1  ", ' [ "1e9999" , 2, {} ] ']) {
    assert.deepEqual(parseJSONDocument(input, "integer"), JSON.parse(input));
  }
  const key = JSON.stringify(text);
  assert.throws(() => parseJSONDocument("{" + key + ":1," + key + ":2}"), /Ambiguous JSON member/);
  assert.throws(() => parseJSONDocument('{"nested":{"a":1,"\\u0061":2}}'), /Ambiguous JSON member/);
  assert.throws(() => parseJSONDocument('{"nested":[' + JSON.stringify(text) + ',"\\ud800"]}'), /Invalid JSON Unicode string/);
  assert.throws(() => parseJSONDocument('{"text":' + JSON.stringify(text) + ',"version":1.00000000000000001}', "integer"), /Invalid JSON wire number/);
});

test("canonical JSON capture rejects non-data and admits required and optional own fields", () => {
  let invoked = 0;
  const plain = { id: "x", optional: null };
  assert.deepEqual({ ...captureJsonRecord(plain, ["id"], ["optional"]) }, plain);
  assert.deepEqual({ ...captureJsonRecord(Object.assign(Object.create(null), { id: "x" }), ["id"]) }, { id: "x" });
  for (const value of [null, [], {}, { id: "x", extra: true },
    Object.assign(Object.create({ toJSON() { invoked++; return plain; } }), plain),
    { get id() { invoked++; return "x"; } },
    Object.defineProperty({ id: "x" }, "optional", { value: 1 }),
    { id: "x", [Symbol("other")]: true },
    new Proxy(plain, { ownKeys() { throw Error("unavailable"); } }),
  ]) assert.equal(captureJsonRecord(value, ["id"], ["optional"]), undefined);
  assert.equal(invoked, 0);
});

test("canonical array capture rejects inconsistent descriptors and never evaluates getters", () => {
  let invoked = 0;
  assert.deepEqual(captureJsonArray([1, 2], 2), [1, 2]);
  assert.deepEqual(captureJsonArray([], 0), []);
  const target = [1, 2]; target.length = 3;
  let reads = 0;
  const unstable = new Proxy(target, {
    getOwnPropertyDescriptor(value, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      return key === "length" && ++reads === 1 ? { ...descriptor, value: 2 } : descriptor;
    },
  });
  const sparse = [1];
  sparse[2] = 3;
  assert.equal(Object.hasOwn(sparse, 1), false);
  for (const value of [unstable, sparse, Object.setPrototypeOf([1, 2], Object.create(Array.prototype)),
    Object.defineProperty([1, 2], "0", { get() { invoked++; return 1; }, enumerable: true }),
    Object.assign([1, 2], { extra: 3 }), [1, 2, 3],
  ]) assert.equal(captureJsonArray(value, 2), undefined);
  assert.equal(invoked, 0);
});

test("explicit HTTP origin admission preserves canonical listener identity across SDKs", () => {
  for (const raw of ["http://localhost:1", "http://127.0.0.1:3211", "http://10.0.2.2:65535", "http://dsh.bthwani.localhost:3212", "http://identity.bthwani.localhost:3211", "http://wlt.bthwani.localhost:3213", "http://[::1]:8080"]) {
    assert.equal(parseExplicitHttpOrigin(raw)?.origin, raw);
  }
  assert.equal(parseExplicitHttpOrigin("https://localhost:8443"), null);
  assert.equal(parseExplicitHttpOrigin("https://localhost:8443", true)?.origin, "https://localhost:8443");
  for (const raw of [null, undefined, 1, {}, ["http://localhost:3211"], new String("http://localhost:3211"),
    "http://localhost", "http://localhost:80", "https://localhost:443", "http://localhost:0", "http://localhost:65536",
    "http://localhost:03211", "http://localhost:3211/", "http://localhost:3211?", "http://localhost:3211#",
    "http://user@localhost:3211", "http://LOCALHOST:3211", "http://127.1:3211", "http://localhost:3211\n",
    " http://localhost:3211", "ftp://localhost:3211", "http://localhost:3211/path"]) {
    assert.equal(parseExplicitHttpOrigin(raw), null);
    assert.equal(parseExplicitHttpOrigin(raw, true), null);
  }
  const hostile = {toString() { assert.fail("Origin coercion"); }};
  assert.equal(parseExplicitHttpOrigin(hostile), null);
  for (const [raw, https] of [["http://127.0.0.1:80", false], ["https://localhost:443", true]]) {
    assert.equal(parseExplicitHttpOrigin(raw, https, true)?.port, "");
    assert.equal(parseExplicitHttpOrigin(raw, https), null);
    for (const bad of [raw + "/", raw + "\n", raw.replace(/:(80|443)$/, ":0$1"), raw.replace(/:(80|443)$/, "")]) {
      assert.equal(parseExplicitHttpOrigin(bad, https, true), null);
    }
  }
  assert.equal(parseExplicitHttpOrigin("https://localhost:443", false, true), null);
  assert.equal(parseExplicitHttpOrigin("http://localhost:0", false, true), null);
});

test("HTTP body rejects a regressed or nonfinite clock in metadata and projection", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const fault of [90, NaN, Infinity, -Infinity]) {
    for (const phase of ["metadata", "projection"]) {
      for (const mode of ["json", "empty"]) {
        now = 100;
        const message = mode === "json" ? new Response("{}", { headers }) : new Response(null);
        const options = {
          mode, maxBytes: mode === "json" ? 32 : 0, timeoutMs: 1000,
          admitHeaders() { if (phase === "metadata") now = fault; },
        };
        let projected = false;
        await assert.rejects(readBoundedBody(message, options, bytes => {
          projected = true;
          if (phase === "projection") now = fault;
          return decodeHTTPText(bytes);
        }), { kind: "deadline" });
        assert.equal(projected, phase === "projection");
        assert.equal(message.body?.locked ?? false, false);
      }
    }
  }
  now = -1;
  await assert.rejects(readBoundedBody(new Response(null), { mode: "empty", maxBytes: 0, timeoutMs: 1000 },
    () => assert.fail("invalid initial clock")), { kind: "bounds" });
});

test("HTTP deadline phases narrow the original cutoff and share permanent clock retirement", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const exchange = createHttpDeadline(1000);
  now = 200;
  const body = exchange.narrow(500);
  assert.equal(body.remaining(), 500);
  now = 400;
  assert.equal(exchange.remaining(), 700);
  assert.equal(body.remaining(), 300);
  now = 399;
  assert.equal(body.remaining(), 0);
  now = 500;
  assert.equal(exchange.remaining(), 0);
  assert.equal(exchange.narrow(1000).remaining(), 0);
  const next = createHttpDeadline(1000);
  now = 1100;
  const shorter = next.narrow(1000);
  assert.equal(shorter.remaining(), 400);
  now = 1500;
  assert.equal(shorter.remaining(), 0);
  assert.equal(next.remaining(), 0);
});

test("every bounded body outcome is admitted only after final lifetime observation", async t => {
  for (const mode of ["json", "empty"]) {
    for (const phase of ["success", "headers", "projection"]) {
      for (const invalidation of ["none", "elapsed", "rollback", "nonfinite", "cancelled"]) {
        await t.test(mode + "/" + phase + "/" + invalidation, async t => {
          let now = 100;
          const caller = new AbortController();
          const refusal = new Error("exact owner policy refusal");
          t.mock.method(performance, "now", () => now);
          const remove = caller.signal.removeEventListener.bind(caller.signal);
          t.mock.method(caller.signal, "removeEventListener", (...args) => {
            remove(...args);
            if (invalidation === "cancelled") caller.abort();
            else if (invalidation !== "none") now = invalidation === "elapsed" ? 2_100 : invalidation === "rollback" ? 99 : NaN;
          });
          const reply = mode === "json" ? new Response("{}", { headers }) : new Response(null, { status: 204 });
          let projections = 0;
          const result = readBoundedBody(reply, {
            mode, maxBytes: mode === "json" ? 32 : 0, timeoutMs: 2000, signal: caller.signal,
            admitHeaders() { if (phase === "headers") throw refusal; },
          }, async bytes => {
            projections++;
            if (phase === "projection") throw refusal;
            return bytes.length;
          });
          if (invalidation !== "none") {
            await assert.rejects(result, { kind: invalidation === "cancelled" ? "cancelled" : "deadline" });
          } else if (phase === "success") {
            assert.equal(await result, mode === "json" ? 2 : 0);
          } else {
            await assert.rejects(result, error => error === refusal);
          }
          assert.equal(projections, phase === "headers" ? 0 : 1);
          assert.equal(reply.body?.locked ?? false, false);
          if (mode === "json") assert.equal(reply.bodyUsed, true);
        });
      }
    }
  }
});

test("an unavailable or unrepresentable native clock retires every dependent observation", async t => {
  let now = 100;
  let throwing = false;
  t.mock.method(performance, "now", () => {
    if (throwing) throw new Error("native time unavailable");
    return now;
  });
  for (const fault of ["exception", Number.MAX_SAFE_INTEGER + 1, NaN, -1, 99]) {
    now = 100;
    throwing = false;
    const clock = createMonotonicClock();
    const parent = createHttpDeadline(1000);
    const first = parent.narrow(500);
    const second = parent.narrow(750);
    assert.equal(clock(), 100);
    assert.equal(first.remaining(), 500);
    throwing = fault === "exception";
    if (!throwing) now = fault;
    assert.equal(clock(), null);
    assert.equal(first.remaining(), 0);
    throwing = false;
    now = 200;
    assert.equal(clock(), null);
    assert.equal(second.remaining(), 0);
    assert.equal(parent.remaining(), 0);
    assert.equal(parent.narrow(1000).remaining(), 0);
    assert.equal(createHttpDeadline(1000).remaining(), 1000);
  }
  now = Number.MAX_SAFE_INTEGER - 1;
  assert.equal(createHttpDeadline(3).valid, false);
  now = Number.MAX_SAFE_INTEGER + 1;
  assert.equal(createHttpDeadline(3).valid, false);
  now = 100;
  throwing = true;
  let cancels = 0;
  const body = new ReadableStream({ cancel() { cancels++; } });
  await assert.rejects(readBoundedBody({ headers, body }, { mode: "json", maxBytes: 32, timeoutMs: 1000 },
    () => assert.fail("unavailable initial clock must never project")), { kind: "bounds" });
  assert.equal(cancels, 1);
  assert.equal(body.locked, false);
  throwing = false;
  for (const phase of ["metadata", "projection"]) {
    const parent = createHttpDeadline(1000);
    const message = new Response("{}", { headers });
    await assert.rejects(readBoundedBody(message, {
      mode: "json", maxBytes: 32, timeoutMs: 500, deadline: parent,
      admitHeaders() { if (phase === "metadata") throwing = true; },
    }, bytes => {
      if (phase === "projection") throwing = true;
      else assert.fail("metadata fault must prevent projection");
      return decodeHTTPText(bytes);
    }), { kind: "deadline" });
    throwing = false;
    assert.equal(parent.remaining(), 0);
    assert.equal(message.body.locked, false);
  }
});

test("empty and streamed representations await the same projection before final lifetime admission", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const kind of ["empty", "json"]) {
    for (const interruption of ["none", "abort", "deadline"]) {
      now = 100;
      const response = kind === "empty" ? new Response(null, { status: 204 }) : new Response("{}", { headers });
      const controller = new AbortController();
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const task = readBoundedBody(response, {
        mode: kind, maxBytes: kind === "empty" ? 0 : 32, timeoutMs: 1000, signal: controller.signal,
      }, async bytes => {
        entered.resolve();
        await release.promise;
        return bytes.length;
      });
      const outcome = task.then(value => ({ value }), error => ({ kind: error.kind }));
      await entered.promise;
      if (interruption === "abort") controller.abort();
      if (interruption === "deadline") now = 1100;
      release.resolve();
      assert.deepEqual(await outcome, interruption === "none"
        ? { value: kind === "empty" ? 0 : 2 }
        : { kind: interruption === "abort" ? "cancelled" : "deadline" }, kind + "/" + interruption);
      assert.equal(response.body?.locked ?? false, false);
    }
  }
});

test("both representations await header admission and never acquire or project after its refusal", async () => {
  for (const kind of ["empty", "json"]) {
    const response = kind === "empty" ? new Response(null, { status: 204 }) : new Response("{}", { headers });
    const controller = new AbortController();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let projections = 0;
    const task = readBoundedBody(response, {
      mode: kind, maxBytes: kind === "empty" ? 0 : 32, timeoutMs: 1000, signal: controller.signal,
      async admitHeaders() { entered.resolve(); await release.promise; },
    }, () => ++projections);
    const outcome = task.then(value => ({ value }), error => ({ kind: error.kind }));
    await entered.promise;
    await new Promise(resolve => setImmediate(resolve));
    const before = { used: response.bodyUsed, locked: response.body?.locked ?? false, projections };
    controller.abort();
    release.resolve();
    assert.deepEqual(await outcome, { kind: "cancelled" }, kind);
    assert.deepEqual(before, { used: false, locked: false, projections: 0 }, kind);
    assert.equal(projections, 0);
    assert.equal(response.body?.locked ?? false, false);
  }
});

test("a stalled projection is interrupted by the native body deadline even without a stream", { timeout: 2000 }, async () => {
  for (const kind of ["empty", "json"]) {
    const response = kind === "empty" ? new Response(null, { status: 204 }) : new Response("{}", { headers });
    const release = Promise.withResolvers();
    const task = readBoundedBody(response, {
      mode: kind, maxBytes: kind === "empty" ? 0 : 32, timeoutMs: 50,
    }, () => release.promise);
    const observed = task.then(value => ({ value }), error => ({ kind: error.kind }));
    let watchdog;
    try {
      const outcome = await Promise.race([observed, new Promise(resolve => {
        watchdog = setTimeout(() => resolve({ kind: "test-watchdog" }), 500);
      })]);
      assert.deepEqual(outcome, { kind: "deadline" }, kind);
    } finally {
      clearTimeout(watchdog);
      release.resolve("late");
      await observed;
    }
    assert.equal(response.body?.locked ?? false, false);
  }
});
