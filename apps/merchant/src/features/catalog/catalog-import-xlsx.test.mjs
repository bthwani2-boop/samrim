import assert from "node:assert/strict";
import { test } from "node:test";
import { BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js";
import { catalogImportByteLimit } from "./catalog-import-data.ts";
import { previewCatalogXlsx } from "./catalog-import-xlsx.ts";

const contentTypes = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;
const rootRelationships = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
const workbook = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Catalog" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
const workbookRelationships = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;
const sharedStrings = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>name</t></si><si><t>price_yer</t></si><si><t>stock_units</t></si><si><t>شاي, &quot;عدني&quot;</t></si>
</sst>`;
const worksheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
  <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>9223372036854775807</v></c><c r="C3" t="n"><v>0</v></c></row>
</sheetData></worksheet>`;

async function workbookBytes({
  sheet = worksheet,
  rootRels = rootRelationships,
  book = workbook,
  bookRels = workbookRelationships,
  types = contentTypes,
  strings = sharedStrings,
  extraParts = [],
  includeSharedStrings = true,
} = {}) {
  const output = new BlobWriter("application/zip");
  const zip = new ZipWriter(output);
  const parts = [
    ["[Content_Types].xml", types],
    ["_rels/.rels", rootRels],
    ["xl/workbook.xml", book],
    ["xl/_rels/workbook.xml.rels", includeSharedStrings ? bookRels : bookRels.replace(/\s*<Relationship[^>]+sharedStrings[^>]+\/>/u, "")],
    ["xl/worksheets/sheet1.xml", sheet],
    ...(includeSharedStrings ? [["xl/sharedStrings.xml", strings]] : []),
    ...extraParts,
  ];
  for (const [path, text] of parts) await zip.add(path, new TextReader(text));
  await zip.close();
  const blob = await output.getData();
  return new Uint8Array(await blob.arrayBuffer());
}

const preview = (bytes, signal = new AbortController().signal) => previewCatalogXlsx(bytes, signal);

test("XLSX preview reads shared strings, preserves exact YER and follows the worksheet row number", async () => {
  const rows = await preview(await workbookBytes());
  assert.deepEqual(rows.map(({ row, name, priceYer, stockUnits, reason }) => ({ row, name, priceYer, stockUnits, reason })), [
    { row: 3, name: 'شاي, "عدني"', priceYer: "9223372036854775807", stockUnits: "0", reason: "owner-review" },
  ]);
});

test("XLSX preview handles inline strings and UTF-8 Arabic without shared strings", async () => {
  const inlineSheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>price_yer</t></is></c><c r="C1" t="inlineStr"><is><t>stock_units</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>قهوة عدنية</t></is></c><c r="B2" t="n"><v>1250</v></c><c r="C2"><v>4</v></c></row>
  </sheetData></worksheet>`;
  const noStringsTypes = contentTypes.replace(/\s*<Override PartName="\/xl\/sharedStrings.xml"[^>]+\/>/u, "");
  const bytes = await workbookBytes({ sheet: inlineSheet, types: noStringsTypes, includeSharedStrings: false });
  const rows = await preview(bytes);
  assert.equal(rows[0].name, "قهوة عدنية");
  assert.equal(rows[0].priceYer, "1250");
  assert.equal(rows[0].reason, "owner-review");
});

test("XLSX formula cells and DTD declarations fail closed", async () => {
  const formula = worksheet.replace('<c r="B3"><v>9223372036854775807</v></c>', '<c r="B3"><f>1+1</f><v>2</v></c>');
  await assert.rejects(preview(await workbookBytes({ sheet: formula })), /XLSX_FORMAT/);
  const dtd = workbook.replace("<workbook", '<!DOCTYPE workbook [<!ENTITY remote SYSTEM "file:///private/data">]><workbook');
  await assert.rejects(preview(await workbookBytes({ book: dtd })), /XLSX_FORMAT/);
});

test("XLSX external relationships, macro payloads and unsupported package parts are rejected", async () => {
  const external = rootRelationships.replace("</Relationships>", '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="https://example.invalid/file.xlsx" TargetMode="External"/></Relationships>');
  await assert.rejects(preview(await workbookBytes({ rootRels: external })), /XLSX_FORMAT/);
  await assert.rejects(preview(await workbookBytes({ extraParts: [["xl/vbaProject.bin", "not executable"]] })), /XLSX_FORMAT/);
  await assert.rejects(preview(await workbookBytes({ extraParts: [["xl/worksheets/sheet2.xml", worksheet]] })), /XLSX_FORMAT/);
});

test("XLSX archive size, expansion and malformed package bounds reject before preview", async () => {
  await assert.rejects(preview(new Uint8Array(catalogImportByteLimit + 1)), /XLSX_LIMIT/);
  const oversizedPart = `<Properties>${"x".repeat(8 * 1024 * 1024)}</Properties>`;
  await assert.rejects(preview(await workbookBytes({ extraParts: [["docProps/core.xml", oversizedPart]] })), /XLSX_LIMIT/);
  await assert.rejects(preview(new Uint8Array([0, 1, 2, 3])), /XLSX_FORMAT/);
});

test("XLSX parser aborts before opening a package when the Store review is retired", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(preview(await workbookBytes(), controller.signal));
});
