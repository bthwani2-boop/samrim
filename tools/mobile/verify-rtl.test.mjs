import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sourceViolations, verifyRtl } from "./verify-rtl.mjs";

const screen = "apps/customer/app/index.tsx";
const document = "packages/expo-experience/src/web-document.tsx";
const entrypoint = 'export { default } from "@bthwani/expo-experience/web-document";';
const spa = "apps/captain/public/index.html";
const spaTemplate = '<!doctype html><html lang="ar" dir="rtl"><head><title>Captain</title></head><body><div id="root"></div></body></html>';
const rootDocument = 'export default function Document(){return <html lang="ar" dir="rtl"><body /></html>;}';
const customerTemplate = spaTemplate.replace("</head>", '<meta name="robots" content="noindex, nofollow" /></head>');

function rejected(source, file = screen) {
  assert.ok(sourceViolations(source, file).length, "Unexpectedly admitted: " + source);
}

test("logical presentation and harmless prose remain admitted", () => {
  for (const source of [
    'import {Stack} from "expo-router"; const view = <Stack />;',
    'const style = {justifyContent:"flex-end",alignItems:"stretch",textAlign:"auto"};',
    'const style = {textAlign: compact ? "center" : "auto",flexDirection:"row"};',
    'const style = {textAlign:"center" as const};',
    '// I18nManager.forceRTL(true)\nconst label = "textAlign: right";',
    'import {I18nManager as NativeDirection} from "react-native"; const rtl=NativeDirection.isRTL;',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("every runtime native direction mutation and alias is rejected", () => {
  for (const source of [
    'I18nManager.forceRTL(true);',
    'I18nManager["forceRTL"](true);',
    'I18nManager?.allowRTL(false);',
    'I18nManager["swapLeftAndRightInRTL"](false);',
    'import {I18nManager as Direction} from "react-native"; Direction.forceRTL(true);',
    'const {forceRTL}=I18nManager; forceRTL(true);',
    'const direction=I18nManager; direction.allowRTL(true);',
    'I18nManager[key](true);',
    'import {LocaleProvider as Provider} from "expo-router"; <Provider />;',
  ]) rejected(source);
});

test("platform-local styles and unrelated business data are not document authorities", () => {
  for (const source of [
    'const style={textAlign:"right"};',
    'const style={textAlign:"left"};',
    'const style={textAlign: compact ? "center" : "right"};',
    'const style={flexDirection:"row-reverse"};',
    'const style={writingDirection:"ltr"};',
    'const style={direction:"rtl"};',
    'style.textAlign="left";',
    '<Input textAlign={"left"} />;',
    '<View dir="rtl" />;',
    '<View dir={value} />;',
    '<Text writingDirection="ltr">+967</Text>;',
    'const message={direction:"incoming"};',
    'const style={get direction(){return "rtl"}};',
    'import {readBoundedBody,decodeHTTPText} from "@bthwani/http-json";const policy={direction:"response"};readBoundedBody(reply,{mode:"json",allowEncoded:policy.direction==="response"},decodeHTTPText);',
    'const payload={direction:unknown};',
    'const layout={[compact?"textAlign":"color"]:"right"};',
    `const layout={[\`text\${"Align"}\`]:"right"};`,
    'const node={dir:"ltr"};node.dir="rtl";',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("retired Expo server documents and replacement JSX roots are rejected on every surface", () => {
  for (const app of ["customer", "merchant", "captain"]) {
    rejected(entrypoint, "apps/" + app + "/app/+html.tsx");
    rejected(rootDocument, "apps/" + app + "/src/features/copied/app/+html.tsx");
  }
  rejected(rootDocument, document);
  rejected("export default function Screen(){return <body />;}");
});

test("invalid syntax fails closed, while valid JS, TS and JSX are admitted", () => {
  rejected('const x = {', screen);
  for (const file of ["screen.ts", "screen.mts", "screen.cts", "screen.js", "screen.mjs", "screen.cjs", "screen.jsx", "screen.tsx"]) {
    const source = 'const style = {textAlign:"center"};';
    assert.deepEqual(sourceViolations(source, "apps/customer/src/" + file), []);
  }
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "bthwani-rtl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, content) => {
    const target = join(root, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    return target;
  };
  for (const app of ["customer", "merchant", "captain"]) mkdirSync(join(root,"apps",app,"app"), { recursive: true });
  for (const app of ["customer", "merchant", "captain"]) put("apps/" + app + "/public/index.html", app === "customer" ? customerTemplate : spaTemplate);
  for (const pkg of ["design-system","expo-experience"]) mkdirSync(join(root,"packages",pkg,"src"), { recursive: true });
  for (const owner of ["identity","dsh","wlt"]) mkdirSync(join(root,"services",owner,"clients"), { recursive: true });
  put("packages/expo-experience/package.json", JSON.stringify({exports:{".":"./src/index.ts"}}));
  return {root,put};
}

test("source inventory covers all authored app and shared rendering formats but not isolated tests", t => {
  const {root,put}=fixture(t);
  put("apps/customer/app/index.tsx", "export default function Screen(){return null;}");
  put("apps/merchant/src/build/layout.mts", 'I18nManager.forceRTL(false);');
  put("apps/captain/src/features/dispatch/layout.MJS", 'I18nManager.allowRTL(false);');
  put("packages/expo-experience/src/shared.tsx", 'import {LocaleProvider} from "expo-router";');
  put("packages/design-system/src/shared.ts", 'document.documentElement.dir="ltr";');
  put("apps/customer/src/features/layout.test.mjs", 'I18nManager.forceRTL(true);');
  const result=verifyRtl(root);
  assert.equal(result.filesChecked,8);
  for (const name of ["src/build/layout.mts","layout.MJS","expo-experience/src/shared.tsx","design-system/src/shared.ts"]) {
    assert.ok(result.issues.some(issue=>issue.includes(name)),name);
  }
  assert.equal(result.issues.length,4);
});

test("RTL inventory includes every shared source and service client owner, not just presentation packages", t => {
  const {root,put}=fixture(t);
  const paths = [
    "packages/device-readiness/src/route-foreground.ts",
    "packages/http-json/src/index.ts",
    "packages/new-shared/src/nested/owner.tsx",
    "services/identity/clients/transport.ts",
    "services/dsh/clients/owner-endpoint.ts",
    "services/wlt/clients/transport.ts",
  ];
  for (const path of paths) put(path, 'document.documentElement.dir="ltr";');
  put("services/identity/clients/legitimate.ts", 'const style={direction:"incoming"};');
  put("packages/new-shared/src/owner.test.mjs", 'I18nManager.forceRTL(true);');
  const result=verifyRtl(root);
  assert.equal(result.filesChecked,10);
  assert.equal(result.issues.length,paths.length);
  for (const path of paths) assert.ok(result.issues.some(issue=>issue.includes(path)),path);
});

test("RTL inventory rejects missing and redirected shared source and service client roots", t => {
  const {root,put}=fixture(t);
  rmSync(join(root,"services/wlt/clients"),{recursive:true});
  put("packages/new-shared/src","not a source directory");
  const outside=join(root,"outside");
  mkdirSync(outside);
  writeFileSync(join(outside,"hidden.ts"),'document.body.dir="ltr";');
  symlinkSync(outside,join(root,"packages","linked-owner"),"junction");
  const {issues}=verifyRtl(root);
  for (const path of ["services/wlt/clients","packages/new-shared/src","packages/linked-owner"])
    assert.ok(issues.some(issue=>issue.includes(path)),path);
  assert.ok(!issues.some(issue=>issue.includes("hidden.ts")));
});

test("the retired document export and implementation cannot return", t => {
  const {root,put}=fixture(t);
  put("packages/expo-experience/package.json", JSON.stringify({exports:{"./web-document":"./src/alternate.tsx"}}));
  put(document, rootDocument);
  const {issues}=verifyRtl(root);
  assert.ok(issues.some(issue=>issue.includes("retired Expo server document export")));
  assert.ok(issues.some(issue=>issue.includes(document)));
});

test("operational native SPAs retain Arabic RTL and reject retired server documents", t => {
  const {root,put}=fixture(t);
  assert.deepEqual(verifyRtl(root).issues, []);
  for (const app of ["customer", "merchant", "captain"]) {
    const template = app === "customer" ? customerTemplate : spaTemplate;
    const file = "apps/" + app + "/public/index.html";
    const retired = "apps/" + app + "/app/+html.tsx";
    for (const value of [
      template.replace(' dir="rtl"', ''),
      template.replace('lang="ar"', 'lang="en"'),
      template.replace('<body>', '<body dir="ltr">'),
      template.replace('dir="rtl"', 'dir="rtl" dir="ltr"'),
      template.replace('<div id="root"></div>', '<div id="root">preloaded</div>'),
      template.replace('<div id="root"></div>', ''),
    ]) {
      put(file,value);
      assert.ok(verifyRtl(root).issues.some(issue=>issue.includes(file)),value);
    }
    put(file,template);
    put(retired,entrypoint);
    assert.ok(verifyRtl(root).issues.some(issue=>issue.includes("retired Expo server document") && issue.includes(retired)));
    rmSync(join(root,retired));
    rmSync(join(root,file));
    assert.ok(verifyRtl(root).issues.some(issue=>issue.includes(file)));
    put(file,template);
  }
});

test("every authored SPA shell rejects competing root, direction and executable authorities", t => {
  const {root,put}=fixture(t);
  for (const app of ["customer", "merchant", "captain"]) {
    const file = "apps/" + app + "/public/index.html";
    const template = app === "customer" ? customerTemplate : spaTemplate;
    const variants = [
      template.replace('id="root"', 'id="root" dir="ltr"'),
      template.replace('id="root"', 'id="root" lang="en"'),
      template.replace('id="root"', 'id="root" style="direction:ltr"'),
      template.replace('id="root"', 'id="root" onclick="this.dir=\'ltr\'"'),
      template.replace('<body>', '<body onload="document.dir=\'ltr\'">'),
      template.replace('<head>', '<head dir="ltr">'),
      template.replace('<div id="root"></div>', '<section><div id="root"></div></section><div id="root"></div>'),
      template.replace('<div id="root"></div>', '<noscript><div id="root"></div></noscript><div id="root"></div>'),
      template.replace('</head>', '<script>document.documentElement.dir="ltr"</script></head>'),
      template.replace('</head>', '<script src="/alternate.js"></script></head>'),
      template.replace('</head>', '<style>#root{direction:ltr}</style></head>'),
      template.replace('</head>', '<style id="expo-reset">#root{direction:ltr}</style></head>'),
      template.replace('</head>', '<link rel="stylesheet" href="/alternate.css"></head>'),
      template.replace('</head>', '<meta http-equiv="refresh" content="0;url=/alternate"></head>'),
      template.replace('</head>', '<meta name="description" content="text" onload="document.dir=\'ltr\'"></head>'),
    ];
    for (const value of variants) {
      put(file,value);
      assert.ok(verifyRtl(root).issues.some(issue=>issue.includes(file)),value);
    }
    put(file,template.replace('</head>','<link rel="manifest" href="/manifest.json"><link rel="icon" href="/favicon.ico"></head>')
      .replace('<body>', '<body><noscript> يجب تفعيل JavaScript لتشغيل التطبيق. </noscript>'));
    assert.deepEqual(verifyRtl(root).issues,[]);
  }
});

test("native Expo reset is admitted but modified and duplicate style owners are refused", t => {
  const {root,put}=fixture(t);
  const appRoot = fileURLToPath(new URL("../../apps/captain/public/index.html", import.meta.url));
  const nativeShell = readFileSync(appRoot,"utf8");
  put(spa,nativeShell);
  assert.deepEqual(verifyRtl(root).issues,[]);
  for (const changed of [
    nativeShell.replace("</style>", "#root { direction: ltr; }</style>"),
    nativeShell.replace("</head>", '<style id="other">body{direction:ltr}</style></head>'),
    nativeShell.replace("</style>", '</style><link rel="stylesheet" href="/other.css">'),
  ]) {
    put(spa,changed);
    assert.ok(verifyRtl(root).issues.some(issue=>issue.includes(spa)));
  }
});

test("Customer shell must retain pre-release indexing refusal", t => {
  const { root, put } = fixture(t);
  for (const bad of [customerTemplate.replace("noindex, nofollow", "index, follow"), customerTemplate.replace('<meta name="robots" content="noindex, nofollow" />', ""), customerTemplate.replace("</head>", '<meta name="robots" content="index" /></head>')]) {
    put("apps/customer/public/index.html", bad);
    assert.ok(verifyRtl(root).issues.some(issue=>issue.includes("unapproved Customer indexing")));
  }
});

test("missing canonical documents and linked source entries fail closed", t => {
  const {root,put}=fixture(t);
  rmSync(join(root,"apps/customer/public/index.html"));
  const target=put("apps/merchant/src/ordinary.ts",'const x=1;');
  linkSync(target,join(root,"apps/merchant/src/hardlink.ts"));
  const outside=join(root,"outside");
  mkdirSync(outside);
  writeFileSync(join(outside,"external.tsx"),'I18nManager.forceRTL(true);');
  try { symlinkSync(outside,join(root,"apps/captain/src"),"junction"); }
  catch(error) { throw new Error("Required linked source fixture failed", {cause:error}); }
  const result=verifyRtl(root);
  assert.ok(result.issues.some(issue=>issue.includes("apps/customer/public/index.html")));
  assert.ok(result.issues.some(issue=>issue.includes("hardlink.ts")));
  assert.ok(result.issues.some(issue=>issue.includes("apps/captain/src")));
  assert.ok(!result.issues.some(issue=>issue.includes("external.tsx")));
});

test("live three Expo hosts and shared presentation source pass the static guard", () => {
  const {filesChecked,issues}=verifyRtl();
  assert.ok(filesChecked>=8);
  assert.deepEqual(issues,[]);
});

test("quoted and computed native direction imports cannot escape ownership", () => {
  for (const source of [
    'const {"I18nManager": Direction}=require("react-native"); Direction.allowRTL(true);',
    'const {"I18nManager": Direction}=require("react-native"); Direction["isRTL"]=false;',
    'import {"LocaleProvider" as Provider} from "expo-router"; <Provider/>;',
    'const {"LocaleProvider":Provider}=require("expo-router"); <Provider/>;',
    'I18nManager.isRTL = false;',
    'I18nManager.isRTL++;',
    'delete I18nManager.isRTL;',
    'I18nManager.isRTL();',
    'const value=Native["I18n"+"Manager"];',
    'const provider=Router["Locale"+"Provider"];',
  ]) rejected(source);
});

test("source inventory rejects wrong roots, generated trees and invalid bytes", t => {
  const {root,put}=fixture(t);
  put("apps/customer/src/malformed.ts", Buffer.from([0xff,0xfe]));
  put("apps/customer/src/.expo/generated.ts", "const x=1;");
  put("apps/customer/src/__tests__/not-source.ts", 'I18nManager.forceRTL(true);');
  put("apps/customer/src/notes.txt", 'I18nManager.forceRTL(true);');
  put("apps/merchant/src", "not a directory");
  rmSync(join(root,"apps/captain/app"),{recursive:true});
  rmSync(join(root,spa));
  rmSync(join(root,"packages/design-system"),{recursive:true});
  const {issues}=verifyRtl(root);
  for(const expected of ["malformed.ts", ".expo", "apps/merchant/src", "apps/captain/app", spa, "packages/design-system"]) assert.ok(issues.some(issue=>issue.includes(expected)),expected);
  assert.equal(issues.length,7);
  assert.ok(verifyRtl(join(root,"missing")).issues.length);
  assert.ok(verifyRtl(join(root,"apps/merchant/src")).issues.length);
});

test("the real source CLI emits source-only success, not runtime acceptance", () => {
  const output=execFileSync(process.execPath,[fileURLToPath(new URL("./verify-rtl.mjs",import.meta.url))],{encoding:"utf8",timeout:30000});
  assert.match(output,/EXPO_RTL_SOURCE_GUARD=PASS files=\d+ native_runtime=NOT_RUN/);
});

test("direction writes are classified by complete assignment targets, not the immediate parent", () => {
  for (const source of [
    '({x:I18nManager.isRTL}=input);',
    '[I18nManager.isRTL]=input;',
    '({nested:[I18nManager.isRTL=false]}=input);',
    '[...I18nManager.doLeftAndRightSwapInRTL]=input;',
    'for (I18nManager.isRTL of input) {}',
    'for (I18nManager.isRTL in input) {}',
    'for ({x:I18nManager.isRTL} of input) {}',
    'import {I18nManager as Direction} from "react-native"; [Direction.isRTL]=input;',
  ]) rejected(source);
  for (const source of [
    'const rtl=I18nManager.isRTL;',
    '({x:other.value=I18nManager.isRTL}=input);',
    '({[I18nManager.isRTL]:other.value}=input);',
    'for (other.value of [I18nManager.isRTL]) {}',
    'other.value += "center";',
    'delete other.value;',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("global Web direction mutations are rejected without banning local direction", () => {
  for (const source of [
    'document.documentElement.dir="ltr";',
    'document.body.lang="en";',
    'document.body.style.direction="ltr";',
    'document.documentElement.style.cssText="direction:ltr";',
    'document.documentElement.setAttribute("dir","ltr");',
    'document.body.setAttribute("LANG","en");',
    'window.document.documentElement.removeAttribute("dir");',
    'globalThis.document.body.toggleAttribute("dir");',
    'self.document.body.setAttributeNS(null,"lang","en");',
    'document.body.removeAttributeNS(null,"dir");',
    'document.body.style.setProperty("direction","ltr");',
    'document.documentElement.style.removeProperty("direction");',
    'document.body.setAttribute(name,value);',
    'document.body[unknown]=value;',
    'delete document.body.dir;',
    'document.body.dir++;',
    'document.body["style"]={direction:"ltr"};',
    'document.body.style.writingDirection="ltr";',
    'document.body.style["direction"]="ltr";',
    'document.body.setAttribute("d"+"ir","ltr");',
  ]) rejected(source);
  for (const source of [
    'const current=document.documentElement.dir;',
    'document.body.appendChild(link);',
    'document.body.setAttribute("id","root");',
    'document.body.style.setProperty("color","red");',
    'const style=document.body.style.direction;',
    'const document={body:{dir:"auto"}};document.body.dir="ltr";',
    'const window={document:{body:{dir:"auto"}}};window.document.body.dir="ltr";',
    'const node=document.createElement("span");node.dir="ltr";',
    'const value=collection[unknown];',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
  for(const source of [
    rootDocument.replace('<body />','<body dir="ltr" />'),
    rootDocument.replace('<body />','<body style={{direction:"ltr"}} />'),
    rootDocument.replace('<body />','<body writingDirection="ltr" />'),
    rootDocument.replace('dir="rtl"','dir="rtl" style={{direction:"ltr"}}'),
  ]) rejected(source,document);
  assert.deepEqual(sourceViolations('export default function Screen(){return <span dir="ltr">+967</span>}',screen),[]);
});

test("finite native authority references remain checked independently of presentation", () => {
  for (const source of [
    'Native[compact?"I18nManager":"View"];',
    'Native[compact?"I18nManager":unknown];',
    'Router[compact?"LocaleProvider":"Stack"];',
    'const {[compact?"forceRTL":"isRTL"]:mutate}=native;',
    'const {[compact?"LocaleProvider":"Stack"]:Provider}=Router;',
    'I18nManager[compact?"isRTL":unknown];',
    'I18nManager[compact?"isRTL":"doLeftAndRightSwapInRTL"]=false;',
    `Native[\`I18n\${"Manager"}\`];`,
    `Router[\`Locale\${"Provider"}\`];`,
    `const {[\`force\${"RTL"}\`]:mutate}=Native;`,
    `I18nManager[\`is\${unknown}\`];`,
    'Native[(a?"I18n":b?"b":c?"c":d?"d":e?"e":"f")+(g?"Manager":h?"h":i?"i":j?"j":k?"k":"l")];',
  ]) rejected(source);
  for (const source of [
    'I18nManager[compact?"isRTL":"doLeftAndRightSwapInRTL"];',
    `I18nManager[\`is\${"RTL"}\`];`,
    'const result=collection[unknown];',
    'const item={get color(){return "red"}};',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("lexical aliases retain global Web direction authority without capturing shadowed local values", () => {
  for (const source of [
    'const root=document.documentElement;root.dir="ltr";',
    'const doc=window.document;const root=doc.body;root.setAttribute("lang","en");',
    'const style=document.body.style;style.setProperty("direction","ltr");',
    'const win=globalThis;const doc=win.document;const root=doc.body;delete root.dir;',
    'const root=document.body;const alias=root;alias.style.direction="ltr";',
    'const root=document.body;function f(document){root.dir="ltr";}',
  ]) rejected(source);
  for (const source of [
    'const root=document.body;const current=root.dir;',
    'const root=document.body;root.appendChild(link);',
    'const style=document.body.style;style.setProperty("color","red");',
    'const doc={body:{dir:"auto"}};const root=doc.body;root.dir="ltr";',
    'const root=document.body;function f(root){root.dir="ltr";}',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("document authority is preserved through finite lexical selection and standard Document writes", () => {
  for (const source of [
    'document.dir="ltr";',
    'const doc=window.document;doc.dir="ltr";',
    'const {document:doc}=window;doc.dir="ltr";',
    'const {documentElement:root}=document;root.dir="ltr";',
    'const {body:{style}}=document;style.direction="ltr";',
    'const {body:root=document.documentElement}=document;root.lang="en";',
    'const {body:root}=document;const next=root;next.setAttribute("dir","ltr");',
    'const root=condition?document.body:document.documentElement;root.dir="ltr";',
    'const root=condition?document.body:local;root.lang="en";',
    'const root=local??document.body;root.dir="ltr";',
    'const root=condition&&document.body;root.dir="ltr";',
    'const key="documentElement";document[key].dir="ltr";',
    'const key="body";const {[key]:root}=document;root.dir="ltr";',
    'const root=document.body;const key="dir";root[key]="ltr";',
    'const root=document.body;const method="setAttribute";root[method]("dir","ltr");',
    'const doc=document;delete doc.dir;',
    'const doc=document;doc[unknown]=value;',
    'const doc=document;[doc.dir]=values;',
  ]) rejected(source);
  for (const source of [
    'const doc=document;const direction=doc.dir;',
    'document.title="Store";',
    'const {body:root}=local;root.dir="ltr";',
    'const {body:root}=document;root.appendChild(link);',
    'const {body:{style}}=document;style.color="red";',
    'const root=condition?local:another;root.dir="ltr";',
    'const root=document.body&&local;root.dir="ltr";',
    'const {body:root}=document;function f(root){root.dir="ltr";}',
    'const {body:root}=document;const {dir}=root;',
    'const key="title";document[key]="Store";',
    'const root=document.body;const method="setAttribute";root[method]("id","root");',
    'const doc={dir:"auto"};doc.dir="ltr";',
    'let root=local;root=another;root.dir="ltr";',
    'let root;root?.appendChild(link);',
    'const { ...local }=document;local.dir="ltr";',
    'const [local]=collection;local.dir="ltr";',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("one finite lexical key model admits safe aliases across native and DOM consumers", () => {
  for (const source of [
    'const key="id";document.body.setAttribute(key,"root");',
    'const prefix="i";const key=prefix+"d";document.body.setAttribute(key,"root");',
    'const key=compact?"id":"class";document.body.setAttribute(key,"root");',
    'const prefix="is";const key=prefix+"RTL";I18nManager[key];',
    'const key=compact?"isRTL":"doLeftAndRightSwapInRTL";I18nManager[key];',
    'const prefix="set";const method=prefix+"Attribute";document.body[method]("id","root");',
    'const attr="dir";const local={setAttribute(){}};local.setAttribute(attr,"ltr");',
    'const attr="dir";function f(attr){const local={};local[attr]="ltr";}',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("finite lexical key chains cannot conceal document or native direction authority", () => {
  for (const source of [
    'const key="I18nManager";Native[key].isRTL=false;',
    'const part="I18n";const key=part+"Manager";Native[key].isRTL=false;',
    'const key=compact?"View":"I18nManager";Native[key];',
    'const part="Locale";const key=part+"Provider";Router[key];',
    'const key="isRTL";I18nManager[key]=false;',
    'const prefix="doc";const key=prefix+"umentElement";document[key].dir="ltr";',
    'const prefix="bo";const key=prefix+"dy";const {[key]:root}=document;root.dir="ltr";',
    'const prefix="set";const method=prefix+"Attribute";document.body[method]("dir","ltr");',
    'const attr=compact?"id":"dir";document.body.setAttribute(attr,"ltr");',
    'const attr="d";const key=attr+"ir";document.body.setAttribute(key,"ltr");',
    'const prop="direction";document.body.style.setProperty(prop,"ltr");',
    'const prop="color";document.body[unknown](prop,"ltr");',
  ]) rejected(source);
  rejected('const prefix="writing";const key=prefix+"Direction";export default function Doc(){return <html lang="ar" dir="rtl"><body style={{[key]:"ltr"}}/></html>;}', document);
  rejected(`const part="dir";const key=\`\${part}\`;document.body[key]="ltr";`);
});
