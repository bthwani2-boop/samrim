import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sourceViolations, verifyRtl } from "./verify-rtl.mjs";

const screen = "apps/customer/app/index.tsx";
const document = "apps/customer/app/+html.tsx";
const rootDocument = 'export default function Document(){return <html lang="ar" dir="rtl"><body /></html>;}';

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

test("physical layout values are rejected structurally in every supported property form", () => {
  for (const source of [
    'const style={textAlign:"right"};',
    'const style={"textAlign":"left"};',
    'const style={["textAlign"]:"right"};',
    'const style={textAlign: compact ? "center" : "right"};',
    'const style={textAlign:"right" as const};',
    'const style={textAlign:"ri"+"ght"};',
    'const style={textAlign: unknown};',
    'const style={flexDirection:"row-reverse"};',
    'const style={writingDirection:"ltr"};',
    'const style={direction:"rtl"};',
    'style.textAlign="left";',
    '<Input textAlign={"left"} />;',
    '<View dir="rtl" />;',
    '<View direction="ltr" />;',
    '<View dir={value} />;',
  ]) rejected(source);
});

test("only the actual exported Arabic document root owns explicit direction", () => {
  assert.deepEqual(sourceViolations(rootDocument, document), []);
  assert.deepEqual(sourceViolations('export default function Document(){return <html {...htmlAttributes} lang="ar" dir="rtl"><body/></html>;}', document), []);
  for (const source of [
    '<html lang="ar" dir="rtl"></html>',
    'export default function Document(){return <View><html lang="ar" dir="rtl"></html></View>;}',
    rootDocument.replace(' dir="rtl"', ""),
    rootDocument.replace('lang="ar"', 'lang="en"'),
    rootDocument.replace('dir="rtl"', 'dir="ltr"'),
    rootDocument.replace('dir="rtl"', 'dir="rtl" {...attrs}'),
    rootDocument.replace('<body />', '<body dir="rtl" />'),
    rootDocument.replace('<body />', '<body><html dir="rtl"/></body>'),
    rootDocument + '\nI18nManager.forceRTL(true);',
  ]) rejected(source, document);
  rejected(rootDocument, "apps/customer/src/features/copied/app/+html.tsx");
  rejected(rootDocument, "apps/captain/app/+html.tsx");
});

test("canonical document attributes admit either order, but reject duplicates and late spreads", () => {
  const wrap = attributes => 'export default function Document(){return <html ' + attributes + '><body /></html>;}';
  for (const attributes of ['dir="rtl" lang="ar"', 'id="root" {...attrs} dir="rtl" lang="ar"', 'lang={"ar"} dir={"rtl"}']) {
    assert.deepEqual(sourceViolations(wrap(attributes), document), []);
  }
  for (const attributes of ['lang="ar" lang="ar" dir="rtl"', 'dir="rtl" lang="ar" dir="rtl"', 'lang="ar" {...attrs} dir="rtl"', 'dir="rtl" {...attrs} lang="ar"', 'lang="ar" dir="rtl" {...attrs}', 'lang="ar" dir={direction}', 'lang dir="rtl"']) {
    rejected(wrap(attributes), document);
  }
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
  for (const app of ["customer", "merchant"]) put("apps/"+app+"/app/+html.tsx", rootDocument);
  for (const pkg of ["design-system","tamagui-config"]) mkdirSync(join(root,"packages",pkg,"src"), { recursive: true });
  return {root,put};
}

test("source inventory covers all authored app and shared rendering formats but not isolated tests", t => {
  const {root,put}=fixture(t);
  put("apps/customer/app/index.tsx", "export default function Screen(){return null;}");
  put("apps/merchant/src/build/layout.mts", 'export const style={textAlign:"right"};');
  put("apps/captain/src/features/dispatch/layout.MJS", 'I18nManager.allowRTL(false);');
  put("packages/tamagui-config/src/shared.tsx", '<View dir="rtl"/>;');
  put("packages/design-system/src/shared.ts", 'const style={textAlign:"left"};');
  put("apps/customer/src/features/layout.test.mjs", 'I18nManager.forceRTL(true);');
  const result=verifyRtl(root);
  assert.equal(result.filesChecked,7);
  for (const name of ["src/build/layout.mts","layout.MJS","tamagui-config/src/shared.tsx","design-system/src/shared.ts"]) {
    assert.ok(result.issues.some(issue=>issue.includes(name)),name);
  }
  assert.equal(result.issues.length,4);
});

test("missing canonical documents and linked source entries fail closed", t => {
  const {root,put}=fixture(t);
  rmSync(join(root,"apps/customer/app/+html.tsx"));
  const target=put("apps/merchant/src/ordinary.ts",'const x=1;');
  linkSync(target,join(root,"apps/merchant/src/hardlink.ts"));
  const outside=join(root,"outside");
  mkdirSync(outside);
  writeFileSync(join(outside,"external.tsx"),'I18nManager.forceRTL(true);');
  try { symlinkSync(outside,join(root,"apps/captain/src"),"junction"); }
  catch(error) { throw new Error("Required linked source fixture failed", {cause:error}); }
  const result=verifyRtl(root);
  assert.ok(result.issues.some(issue=>issue.includes("apps/customer/app/+html.tsx")));
  assert.ok(result.issues.some(issue=>issue.includes("hardlink.ts")));
  assert.ok(result.issues.some(issue=>issue.includes("apps/captain/src")));
  assert.ok(!result.issues.some(issue=>issue.includes("external.tsx")));
});

test("live three Expo hosts and shared presentation source pass the static guard", () => {
  const {filesChecked,issues}=verifyRtl();
  assert.ok(filesChecked>=9);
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

test("known direction expressions and document control flow are checked without execution", () => {
  for (const source of [
    'const style={textAlign: center ? "center" : "auto"};',
    'const style={textAlign: center ? "center" : value};',
    'const style={textAlign: "cent"+"er"};',
    'const style={textAlign: "cen"+value};',
    'const style={textAlign: (("center" as string)!)};',
    'const style={textAlign: <string>"center"};',
  ]) {
    const file = source.includes('<string>') ? 'screen.ts' : screen;
    if(source.includes('value')) rejected(source,file);
    else assert.deepEqual(sourceViolations(source,file),[]);
  }
  assert.deepEqual(sourceViolations('export default () => <html lang="ar" dir="rtl"/>;',document),[]);
  assert.deepEqual(sourceViolations('export default function Doc(){const f=()=>{return null};return <html lang="ar" dir="rtl"/>;}',document),[]);
  for(const source of [
    'export default 1;',
    'export default function Doc(){if (x) return null;return <html lang="ar" dir="rtl"/>;}',
    'export default function Doc(){return <html lang="ar" dir="rtl"/>; x();}',
    'export default function Doc(){return <html lang="ar" dir="rtl" lang="en"/>;}',
    'const style={textAlign: null};',
    '<View textAlign/>;',
    'const style={textAlign: unknown ? "center" : "auto"}; style["textAlign"]="left";',
  ]) rejected(source,source.startsWith('export')?document:screen);
});

test("source inventory rejects wrong roots, generated trees and invalid bytes", t => {
  const {root,put}=fixture(t);
  put("apps/customer/src/malformed.ts", Buffer.from([0xff,0xfe]));
  put("apps/customer/src/.expo/generated.ts", "const x=1;");
  put("apps/customer/src/__tests__/not-source.ts", 'I18nManager.forceRTL(true);');
  put("apps/customer/src/notes.txt", 'I18nManager.forceRTL(true);');
  put("apps/merchant/src", "not a directory");
  rmSync(join(root,"apps/captain/app"),{recursive:true});
  rmSync(join(root,"packages/design-system"),{recursive:true});
  const {issues}=verifyRtl(root);
  for(const expected of ["malformed.ts", ".expo", "apps/merchant/src", "apps/captain/app", "packages/design-system"]) assert.ok(issues.some(issue=>issue.includes(expected)),expected);
  assert.equal(issues.length,5);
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
    '({x:style.textAlign}=input);',
    '[style.textAlign]=input;',
    '({nested:[style["textAlign"]="center"]}=input);',
    '[...style.textAlign]=input;',
    'for (style.textAlign of input) {}',
    'for (style.textAlign in input) {}',
    'for ([style.textAlign] of input) {}',
    'style.textAlign += "center";',
    'style.textAlign ||= "center";',
    'style.textAlign ??= "center";',
    'style.textAlign &&= "center";',
    'style.textAlign++;',
    '++style["textAlign"];',
    'delete style.textAlign;',
  ]) rejected(source);
  for (const source of [
    'const rtl=I18nManager.isRTL;',
    'style.textAlign="center";',
    'style["textAlign"]=condition ? "center" : "auto";',
    'const align=style.textAlign;',
    '({x:other.value=I18nManager.isRTL}=input);',
    '({[I18nManager.isRTL]:other.value}=input);',
    'for (other.value of [I18nManager.isRTL]) {}',
    'for (const value of [style.textAlign]) {}',
    'other.value += "center";',
    'delete other.value;',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("HTTP framing options use the actual lexical owner, never presentation direction", () => {
  const direct = 'import {readBoundedJSON} from "@bthwani/http-json";';
  const aliased = 'import {readBoundedJSON as readJSON} from "@bthwani/http-json";';
  for (const source of [
    direct + 'readBoundedJSON(message,{direction:"request",signal,maxBytes:512,timeoutMs:2000});',
    aliased + 'readJSON(reply,{direction:"response",signal,maxBytes:4096,timeoutMs:2000});',
    aliased + 'readJSON(request,{["direction"]:"request",signal,maxBytes:512,timeoutMs:2000});',
    direct + 'async function load(){return await readBoundedJSON(message,{direction:incoming?"request":"response",signal,maxBytes:512,timeoutMs:2000});}',
    aliased + 'function consume(){return readJSON(reply,{direction:"response"});}',
    aliased + 'function unrelated(readJSON){return readJSON(reply,options);} readJSON(reply,{direction:"response"});',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
  for (const source of [
    'const style={direction:"request"};',
    '<View direction="response"/>;',
    'readJSON(reply,{direction:"response"});',
    'import {readBoundedJSON as readJSON} from "other";readJSON(reply,{direction:"response"});',
    aliased + 'function consume(readJSON){return readJSON(reply,{direction:"response"});}',
    aliased + 'function consume(){const readJSON=other;return readJSON(reply,{direction:"response"});}',
    aliased + 'readJSON(reply,{direction:"rtl"});',
    aliased + 'readJSON(reply,{direction:"auto"});',
    aliased + 'readJSON(reply,{direction:unknown});',
    aliased + 'readJSON(reply,{direction:"response",...other});',
    aliased + 'readJSON(reply,{direction:"response",direction:"rtl"});',
    aliased + 'readJSON(reply,{direction:"response",["direction"]:"request"});',
    aliased + 'readJSON(reply,{direction:"response",[unknown]:"request"});',
    aliased + 'readJSON(reply,{direction:"response",direction(){return "rtl";}});',
    aliased + 'readJSON(...replies,{direction:"response"});',
    aliased + 'const style={direction:"response"};readJSON(reply,style);',
    aliased + 'readJSON(reply,{direction:"response",style:{direction:"rtl"}});',
    aliased + 'readJSON(reply,{direction:"response",textAlign:"right"});',
    aliased + 'readJSON({direction:"response"},{direction:"request"});',
    aliased + 'const render=readJSON;render(reply,{direction:"response"});',
    'import type {readBoundedJSON} from "@bthwani/http-json";readBoundedJSON(message,{direction:"request"});',
    'import {type readBoundedJSON} from "@bthwani/http-json";readBoundedJSON(message,{direction:"request"});',
  ]) rejected(source);
  const mixed = aliased +
    'readJSON(reply,{direction:"response"}); function consume(readJSON){return readJSON(reply,{direction:"response"});}';
  assert.equal(sourceViolations(mixed, screen).length, 1);
});


test("every statically visible directional property alternative retains its admission rule", () => {
  for (const source of [
    'const style={[compact?"textAlign":"color"]:"right"};',
    'style[compact?"textAlign":"color"]="left";',
    'style[compact?"text"+"Align":unknown]="left";',
    'const style={textAlign:"cen"+unknown};',
    'const style={textAlign:(a?"a":b?"b":c?"c":d?"d":e?"e":"f")+(g?"g":h?"h":i?"i":j?"j":k?"k":"l")};',
    'const style={[compact?"writingDirection":"other"]:unknown};',
    'const style={get direction(){return "rtl"}};',
    'const style={set [compact?"textAlign":"color"](value){}};',
    'const style={["flex"+"Direction"](){return "row-reverse"}};',
    'Native[compact?"I18nManager":"View"];',
    'Native[compact?"I18nManager":unknown];',
    'Router[compact?"LocaleProvider":"Stack"];',
    'const {[compact?"forceRTL":"isRTL"]:mutate}=native;',
    'const {[compact?"LocaleProvider":"Stack"]:Provider}=Router;',
    'I18nManager[compact?"isRTL":unknown];',
    'I18nManager[compact?"isRTL":"doLeftAndRightSwapInRTL"]=false;',
    'import {readBoundedJSON} from "@bthwani/http-json";readBoundedJSON(reply,{[compact?"direction":"other"]:"response"});',
  ]) rejected(source);
  for (const source of [
    'const style={[compact?"textAlign":"color"]:"center"};',
    'style[compact?"textAlign":"color"]="auto";',
    'const style={[compact?"color":"backgroundColor"]:"red"};',
    'I18nManager[compact?"isRTL":"doLeftAndRightSwapInRTL"];',
    'const style={get color(){return "red"}};',
    'import {readBoundedJSON} from "@bthwani/http-json";readBoundedJSON(reply,{[compact?"direction":"direction"]:"response"});',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});

test("bounded literal domains distinguish unknown input from incomplete analysis", () => {
  const wide = `(a?"text":b?"b":c?"c":d?"d":e?"e":"f")+(g?"Align":h?"h":i?"i":j?"j":k?"k":"l")`;
  for (const source of [
    'const style={[`text${"Align"}`]:"right"};',
    'const style={[`text${x?"Align":"Color"}`]:"right"};',
    'Native[`I18n${"Manager"}`];',
    'Router[`Locale${"Provider"}`];',
    'const {[`force${"RTL"}`]:mutate}=Native;',
    'I18nManager[`is${unknown}`];',
    'const style={textAlign:`cen${unknown}`};',
    `style[${wide}]="left";`,
    `const style={[${wide}]:"center"};`,
    `Native[${wide}];`,
    `const {[${wide}]:value}=Native;`,
    `const style={[x?(${wide}):"color"]:"center"};`,
  ]) rejected(source);
  for (const source of [
    'const style={textAlign:`cen${"ter"}`};',
    'const style={[`text${x?"Align":"Color"}`]:"center"};',
    'I18nManager[`is${"RTL"}`];',
    'const style={textAlign:`${x?"auto":"center"}`};',
    'const result=collection[unknown];',
    'const style={[`background${unknown}`]:"red"};',
    'const style={[`background${"Color"}`]:"red"};',
  ]) assert.deepEqual(sourceViolations(source, screen), [], source);
});
