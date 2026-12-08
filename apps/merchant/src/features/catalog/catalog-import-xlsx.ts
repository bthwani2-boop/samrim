import { type FileEntry, Uint8ArrayReader, ZipReader } from "@zip.js/zip.js";
import { SaxesParser } from "saxes";
import { type CatalogImportPreviewRow, type CatalogImportRecord, catalogImportByteLimit, previewCatalogRecords } from "./catalog-import-data.ts";

const entryLimit = 32;
const totalUncompressedLimit = 16 * 1024 * 1024;
const partUncompressedLimit = 8 * 1024 * 1024;
const xmlNodeLimit = 120_000;
const xmlDepthLimit = 32;
const xmlTextLimit = 16 * 1024 * 1024;
const sharedStringLimit = 20_000;

type XmlNode = { name: string; attributes: Record<string, string>; children: XmlNode[]; text: string };

const fixedParts = new Set([
  "[Content_Types].xml", "_rels/.rels", "docProps/app.xml", "docProps/core.xml",
  "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedStrings.xml",
  "xl/styles.xml", "xl/theme/theme1.xml",
]);
const allowedDirectories = new Set(["_rels/", "docProps/", "xl/", "xl/_rels/", "xl/worksheets/", "xl/theme/"]);
const forbiddenElementNames = new Set([
  "f", "definedName", "definedNames", "externalReference", "externalReferences",
  "externalLink", "externalLinks", "hyperlink", "hyperlinks", "oleObject", "oleObjects",
  "vbaProject", "controls", "control", "legacyDrawing", "drawing", "altDrawing", "extLst",
]);

function fail(code: "XLSX_FORMAT" | "XLSX_LIMIT" | "XLSX_HEADER"): never {
  throw new Error(code);
}

function parseXml(source: string, counts: { nodes: number; text: number }): XmlNode {
  if (source.length > partUncompressedLimit) fail("XLSX_LIMIT");
  const parser = new SaxesParser({ xmlns: false });
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  parser.on("doctype", () => fail("XLSX_FORMAT"));
  parser.on("cdata", () => fail("XLSX_FORMAT"));
  parser.on("processinginstruction", () => fail("XLSX_FORMAT"));
  parser.on("error", () => fail("XLSX_FORMAT"));
  parser.on("opentag", tag => {
    counts.nodes++;
    if (counts.nodes > xmlNodeLimit || stack.length >= xmlDepthLimit) fail("XLSX_LIMIT");
    const node: XmlNode = { name: tag.name, attributes: tag.attributes, children: [], text: "" };
    const parent = stack.at(-1);
    if (!parent) {
      if (root) fail("XLSX_FORMAT");
      root = node;
    } else {
      parent.children.push(node);
    }
    stack.push(node);
  });
  parser.on("closetag", () => { stack.pop(); });
  parser.on("text", text => {
    counts.text += text.length;
    if (counts.text > xmlTextLimit) fail("XLSX_LIMIT");
    const top = stack.at(-1);
    if (top) top.text += text;
    else if (text.trim() !== "") fail("XLSX_FORMAT");
  });
  try {
    parser.write(source).close();
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("XLSX_")) throw cause;
    fail("XLSX_FORMAT");
  }
  if (!root || stack.length !== 0) fail("XLSX_FORMAT");
  return root;
}

function scanUnsupported(node: XmlNode): void {
  const localName = node.name.includes(":") ? node.name.slice(node.name.lastIndexOf(":") + 1) : node.name;
  if (forbiddenElementNames.has(localName)) fail("XLSX_FORMAT");
  for (const child of node.children) scanUnsupported(child);
}

function children(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter(child => child.name === name);
}

function onlyChild(node: XmlNode, name: string, required = true): XmlNode | undefined {
  const matches = children(node, name);
  if (matches.length > 1 || (required && matches.length !== 1)) fail("XLSX_FORMAT");
  return matches[0];
}

function requiredChild(node: XmlNode, name: string): XmlNode {
  const match = onlyChild(node, name, true);
  if (!match) fail("XLSX_FORMAT");
  return match;
}

function requiredXmlPart(xmlParts: ReadonlyMap<string, XmlNode>, path: string): XmlNode {
  const part = xmlParts.get(path);
  if (!part) fail("XLSX_FORMAT");
  return part;
}

function attribute(node: XmlNode, name: string): string | undefined {
  return node.attributes[name];
}

function textValue(node: XmlNode): string {
  if (node.children.length !== 0) fail("XLSX_FORMAT");
  return node.text;
}

function noUnknownChildren(node: XmlNode, allowed: ReadonlySet<string>): void {
  if (node.children.some(child => !allowed.has(child.name))) fail("XLSX_FORMAT");
}

function packageContentTypes(root: XmlNode, fileNames: ReadonlySet<string>): Map<string, string> {
  if (root.name !== "Types") fail("XLSX_FORMAT");
  noUnknownChildren(root, new Set(["Default", "Override"]));
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const item of children(root, "Default")) {
    const extension = attribute(item, "Extension")?.toLowerCase();
    const value = attribute(item, "ContentType");
    if (!extension || !value || defaults.has(extension)) fail("XLSX_FORMAT");
    defaults.set(extension, value);
  }
  if (defaults.get("rels") !== "application/vnd.openxmlformats-package.relationships+xml" ||
      defaults.get("xml") !== "application/xml" || defaults.size !== 2) fail("XLSX_FORMAT");
  for (const item of children(root, "Override")) {
    const partName = attribute(item, "PartName");
    const value = attribute(item, "ContentType");
    if (!partName?.startsWith("/") || !value || overrides.has(partName)) fail("XLSX_FORMAT");
    const path = partName.slice(1);
    if (!fileNames.has(path)) fail("XLSX_FORMAT");
    if (/macroEnabled|vbaProject|externalLink|activex|oleObject|queryTable|connection/iu.test(value)) fail("XLSX_FORMAT");
    overrides.set(partName, value);
  }
  const expected: Record<string, string> = {
    "xl/workbook.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
    "xl/sharedStrings.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml",
    "xl/styles.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
    "xl/theme/theme1.xml": "application/vnd.openxmlformats-officedocument.theme+xml",
    "docProps/core.xml": "application/vnd.openxmlformats-package.core-properties+xml",
    "docProps/app.xml": "application/vnd.openxmlformats-officedocument.extended-properties+xml",
  };
  for (const path of fileNames) {
    if (path === "[Content_Types].xml") continue;
    const actual = overrides.get(`/${path}`) ?? defaults.get(path.slice(path.lastIndexOf(".") + 1));
    const worksheet = /^xl\/worksheets\/sheet[1-9][0-9]*\.xml$/u.test(path);
    const expectedType = path.endsWith(".rels") ? "application/vnd.openxmlformats-package.relationships+xml"
      : worksheet ? "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" : expected[path];
    if (!expectedType || actual !== expectedType) fail("XLSX_FORMAT");
  }
  return overrides;
}

type Relationship = Readonly<{ id: string; type: string; target: string }>;
function relationships(root: XmlNode, allowedTypes: ReadonlySet<string>): Relationship[] {
  if (root.name !== "Relationships") fail("XLSX_FORMAT");
  noUnknownChildren(root, new Set(["Relationship"]));
  const ids = new Set<string>();
  return children(root, "Relationship").map(item => {
    const id = attribute(item, "Id");
    const typeUrl = attribute(item, "Type");
    const target = attribute(item, "Target");
    const mode = attribute(item, "TargetMode");
    if (!id || id.length > 64 || ids.has(id) || !typeUrl || !target || (mode !== undefined && mode !== "Internal") ||
        target.startsWith("/") || target.includes("\\") || target.includes(":") || target.includes("?") || target.includes("#") ||
        target.split("/").some(part => part === ".." || part === "." || part === "")) fail("XLSX_FORMAT");
    const type = typeUrl.slice(typeUrl.lastIndexOf("/") + 1);
    if (!allowedTypes.has(type)) fail("XLSX_FORMAT");
    ids.add(id);
    return { id, type, target };
  });
}

function relationshipTarget(rels: readonly Relationship[], type: string, required = false): string | undefined {
  const matches = rels.filter(relation => relation.type === type);
  if (matches.length > 1 || (required && matches.length !== 1)) fail("XLSX_FORMAT");
  return matches[0]?.target;
}

function sharedStrings(root: XmlNode | undefined): string[] {
  if (!root) return [];
  if (root.name !== "sst") fail("XLSX_FORMAT");
  noUnknownChildren(root, new Set(["si"]));
  if (root.children.length > sharedStringLimit) fail("XLSX_LIMIT");
  return root.children.map(item => {
    if (item.name !== "si") fail("XLSX_FORMAT");
    const pieces: string[] = [];
    for (const child of item.children) {
      if (child.name === "t") pieces.push(textValue(child));
      else if (child.name === "r") {
        noUnknownChildren(child, new Set(["rPr", "t"]));
        const textNode = requiredChild(child, "t");
        pieces.push(textValue(textNode));
      } else fail("XLSX_FORMAT");
    }
    return pieces.join("");
  });
}

function inlineString(node: XmlNode): string {
  if (node.name !== "is") fail("XLSX_FORMAT");
  const pieces: string[] = [];
  for (const child of node.children) {
    if (child.name === "t") pieces.push(textValue(child));
    else if (child.name === "r") {
      noUnknownChildren(child, new Set(["rPr", "t"]));
      const textNode = requiredChild(child, "t");
      pieces.push(textValue(textNode));
    } else fail("XLSX_FORMAT");
  }
  return pieces.join("");
}

function worksheetRecords(root: XmlNode, strings: readonly string[]): CatalogImportRecord[] {
  if (root.name !== "worksheet") fail("XLSX_FORMAT");
  const allowedSheetChildren = new Set(["dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "autoFilter", "pageMargins", "pageSetup", "headerFooter"]);
  noUnknownChildren(root, allowedSheetChildren);
  const data = requiredChild(root, "sheetData");
  noUnknownChildren(data, new Set(["row"]));
  if (data.children.length < 2) fail("XLSX_HEADER");
  if (data.children.length > 5001) fail("XLSX_LIMIT");
  const records: CatalogImportRecord[] = [];
  let previousRow = 0;
  for (const rowNode of data.children) {
    const rowText = attribute(rowNode, "r");
    const row = rowText && /^[1-9][0-9]{0,3}$/u.test(rowText) ? Number(rowText) : NaN;
    if (!Number.isSafeInteger(row) || row > 5001 || row <= previousRow) fail(row > 5001 ? "XLSX_LIMIT" : "XLSX_FORMAT");
    previousRow = row;
    noUnknownChildren(rowNode, new Set(["c"]));
    const cells = ["", "", ""];
    const seen = new Set<number>();
    for (const cell of rowNode.children) {
      const ref = attribute(cell, "r");
      const match = ref?.match(/^([A-Z]{1,3})([1-9][0-9]*)$/u);
      const cellRow = match ? Number(match[2]) : NaN;
      const colLetters = match?.[1];
      if (!match || !colLetters || cellRow !== row) fail("XLSX_FORMAT");
      let column = 0;
      for (const char of colLetters) column = column * 26 + char.charCodeAt(0) - 64;
      if (column < 1 || column > 3 || seen.has(column)) fail("XLSX_FORMAT");
      seen.add(column);
      const type = attribute(cell, "t") ?? "n";
      noUnknownChildren(cell, new Set(["v", "is"]));
      const valueNode = onlyChild(cell, "v", false);
      const inlineNode = onlyChild(cell, "is", false);
      if (type === "inlineStr") {
        if (valueNode) fail("XLSX_FORMAT");
        cells[column - 1] = inlineNode ? inlineString(inlineNode) : "";
      } else {
        if (inlineNode) fail("XLSX_FORMAT");
        const value = valueNode ? textValue(valueNode) : "";
        if (type === "s") {
          if (!/^(0|[1-9][0-9]*)$/u.test(value)) fail("XLSX_FORMAT");
          const index = Number(value);
          const shared = strings[index];
          if (!Number.isSafeInteger(index) || shared === undefined) fail("XLSX_FORMAT");
          cells[column - 1] = shared;
        } else if (type === "n" || type === "str") {
          cells[column - 1] = value;
        } else fail("XLSX_FORMAT");
      }
    }
    records.push({ row, cells });
  }
  const header = records.shift();
  if (header?.row !== 1 || header.cells.length !== 3 ||
      header.cells[0] !== "name" || header.cells[1] !== "price_yer" || header.cells[2] !== "stock_units") fail("XLSX_HEADER");
  if (records.length === 0) fail("XLSX_HEADER");
  return records;
}

function validateWorkbook(root: XmlNode, rels: readonly Relationship[]): string {
  if (root.name !== "workbook") fail("XLSX_FORMAT");
  noUnknownChildren(root, new Set(["fileVersion", "workbookPr", "bookViews", "sheets", "calcPr"]));
  const sheets = requiredChild(root, "sheets");
  noUnknownChildren(sheets, new Set(["sheet"]));
  const sheet = sheets.children[0];
  if (sheets.children.length !== 1 || !sheet) fail("XLSX_FORMAT");
  const sheetId = attribute(sheet, "r:id");
  if (!sheetId || (attribute(sheet, "state") !== undefined && attribute(sheet, "state") !== "visible")) fail("XLSX_FORMAT");
  const worksheetTarget = relationshipTarget(rels, "worksheet", true);
  const relation = rels.find(item => item.id === sheetId && item.type === "worksheet");
  if (!relation || !/^worksheets\/sheet[1-9][0-9]*\.xml$/u.test(relation.target)) fail("XLSX_FORMAT");
  if (relation.target !== worksheetTarget ||
      rels.length !== 1 + Number(rels.some(item => item.type === "sharedStrings")) +
        Number(rels.some(item => item.type === "styles")) + Number(rels.some(item => item.type === "theme"))) fail("XLSX_FORMAT");
  return `xl/${relation.target}`;
}

function validateRootRelationships(rels: readonly Relationship[]): void {
  if (relationshipTarget(rels, "officeDocument", true) !== "xl/workbook.xml") fail("XLSX_FORMAT");
  const core = relationshipTarget(rels, "core-properties");
  const app = relationshipTarget(rels, "extended-properties");
  if ((core !== undefined && core !== "docProps/core.xml") || (app !== undefined && app !== "docProps/app.xml") ||
      rels.length !== 1 + Number(core !== undefined) + Number(app !== undefined)) fail("XLSX_FORMAT");
}

export async function previewCatalogXlsx(
  bytes: Uint8Array,
  signal: AbortSignal,
  checkpoint?: () => void,
): Promise<CatalogImportPreviewRow[]> {
  const check = () => {
    signal.throwIfAborted();
    checkpoint?.();
  };
  if (bytes.byteLength === 0 || bytes.byteLength > catalogImportByteLimit) fail("XLSX_LIMIT");
  const reader = new ZipReader(new Uint8ArrayReader(bytes), { signal, checkCrc32: true, strictness: "strict" });
  const entries = new Map<string, FileEntry>();
  const xmlParts = new Map<string, XmlNode>();
  let count = 0;
  let totalUncompressed = 0;
  let workbookSheetPath: string | undefined;
  try {
    for await (const entry of reader.getEntriesGenerator({ strictness: "strict", checkAmbiguity: true, filenameValidation: "strict" })) {
      check();
      count++;
      if (count > entryLimit) fail("XLSX_LIMIT");
      if (entry.directory) {
        if (!allowedDirectories.has(entry.filename) || entry.uncompressedSize !== 0) fail("XLSX_FORMAT");
        continue;
      }
      if (entry.encrypted || entry.symlink || entry.executable) fail("XLSX_FORMAT");
      const path = entry.filename;
      const isSheet = /^xl\/worksheets\/sheet[1-9][0-9]*\.xml$/u.test(path);
      if (!fixedParts.has(path) && !isSheet) fail("XLSX_FORMAT");
      if (entries.has(path)) fail("XLSX_FORMAT");
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize <= 0 || entry.uncompressedSize > partUncompressedLimit) fail("XLSX_LIMIT");
      totalUncompressed += entry.uncompressedSize;
      if (totalUncompressed > totalUncompressedLimit) fail("XLSX_LIMIT");
      entries.set(path, entry);
    }
    if (!entries.has("[Content_Types].xml") || !entries.has("_rels/.rels") ||
        !entries.has("xl/workbook.xml") || !entries.has("xl/_rels/workbook.xml.rels")) fail("XLSX_FORMAT");

    const xmlCounts = { nodes: 0, text: 0 };
    for (const [path, entry] of entries) {
      check();
      const rawBytes = new Uint8Array(entry.uncompressedSize);
      let offset = 0;
      await entry.getData(new WritableStream<Uint8Array>({
        write(chunk) {
          check();
          if (chunk.byteLength > rawBytes.byteLength - offset) fail("XLSX_LIMIT");
          rawBytes.set(chunk, offset);
          offset += chunk.byteLength;
        },
      }), {
        signal, checkCrc32: true, strictness: "strict", checkOverlappingEntry: true,
      });
      check();
      if (offset !== rawBytes.byteLength) fail("XLSX_FORMAT");
      let raw: string;
      try {
        raw = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
      } catch {
        fail("XLSX_FORMAT");
      }
      const root = parseXml(raw, xmlCounts);
      scanUnsupported(root);
      xmlParts.set(path, root);
    }

    const fileNames = new Set(entries.keys());
    packageContentTypes(requiredXmlPart(xmlParts, "[Content_Types].xml"), fileNames);
    const rootRels = relationships(requiredXmlPart(xmlParts, "_rels/.rels"), new Set(["officeDocument", "core-properties", "extended-properties"]));
    validateRootRelationships(rootRels);
    for (const [type, path] of [["core-properties", "docProps/core.xml"], ["extended-properties", "docProps/app.xml"]] as const) {
      if ((relationshipTarget(rootRels, type) !== undefined) !== entries.has(path)) fail("XLSX_FORMAT");
    }
    const workbookRels = relationships(requiredXmlPart(xmlParts, "xl/_rels/workbook.xml.rels"), new Set(["worksheet", "sharedStrings", "styles", "theme"]));
    workbookSheetPath = validateWorkbook(requiredXmlPart(xmlParts, "xl/workbook.xml"), workbookRels);
    if (!entries.has(workbookSheetPath) || !xmlParts.has(workbookSheetPath)) fail("XLSX_FORMAT");
    const worksheets = [...entries.keys()].filter(path => /^xl\/worksheets\/sheet[1-9][0-9]*\.xml$/u.test(path));
    if (worksheets.length !== 1 || worksheets[0] !== workbookSheetPath) fail("XLSX_FORMAT");
    const sharedTarget = relationshipTarget(workbookRels, "sharedStrings");
    if (sharedTarget && sharedTarget !== "sharedStrings.xml") fail("XLSX_FORMAT");
    const stylesTarget = relationshipTarget(workbookRels, "styles");
    const themeTarget = relationshipTarget(workbookRels, "theme");
    if ((stylesTarget && stylesTarget !== "styles.xml") || (themeTarget && themeTarget !== "theme/theme1.xml")) fail("XLSX_FORMAT");
    const sharedPath = sharedTarget ? `xl/${sharedTarget}` : undefined;
    if ((sharedPath !== undefined) !== entries.has("xl/sharedStrings.xml")) fail("XLSX_FORMAT");
    if ((stylesTarget !== undefined) !== entries.has("xl/styles.xml") || (themeTarget !== undefined) !== entries.has("xl/theme/theme1.xml")) fail("XLSX_FORMAT");
    const strings = sharedStrings(sharedPath ? xmlParts.get(sharedPath) : undefined);
    const records = worksheetRecords(requiredXmlPart(xmlParts, workbookSheetPath), strings);
    check();
    return previewCatalogRecords(records);
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof Error && cause.message.startsWith("XLSX_")) throw cause;
    throw new Error("XLSX_FORMAT");
  } finally {
    await reader.close().catch(() => undefined);
  }
}
