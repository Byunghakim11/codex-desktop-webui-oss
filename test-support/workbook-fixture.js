// Deterministic synthetic OOXML/ZIP fixtures. Never real user document content.
import { deflateRawSync } from "node:zlib";

const XMLNS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const XMLNS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const XMLNS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const XMLNS_CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const CT_WORKBOOK = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const CT_WORKSHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const CT_SHARED_STRINGS = "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = String(entry.name);
    const nameBytes = Buffer.from(name, "utf8");
    if (nameBytes.length > 0xffff) throw new Error("fixture entry name too long");
    const raw = entry.data === undefined ? Buffer.alloc(0) : Buffer.from(entry.data);
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const uncompressedSize = entry.declaredUncompressedSize ?? raw.length;
    const compressedSize = entry.declaredCompressedSize ?? compressed.length;
    const checksum = entry.crc32 ?? crc32(raw);
    let flags = entry.flags ?? 0;
    if (entry.encrypted) flags |= 0x0001;
    flags |= 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalFileAttributes ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }

  if (entries.length > 0xffff) throw new Error("fixture has too many entries");
  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export function worksheetXml({ dimension = "A1", sheetData = "", extra = "" } = {}) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<worksheet xmlns="${XMLNS_MAIN}" xmlns:r="${XMLNS_REL}">`
    + `<dimension ref="${escapeXml(dimension)}"/>`
    + `<sheetData>${sheetData}</sheetData>${extra}</worksheet>`;
}

export function rowXml(index, cells) {
  return `<row r="${index}">${cells}</row>`;
}

export function cellXml(ref, { type, style, formula, value, inline, inlineRaw } = {}) {
  let attributes = ` r="${escapeXml(ref)}"`;
  if (type) attributes += ` t="${escapeXml(type)}"`;
  if (style !== undefined) attributes += ` s="${escapeXml(style)}"`;
  if (inline !== undefined || inlineRaw !== undefined) {
    const content = inlineRaw ?? `<t xml:space="preserve">${escapeXml(inline ?? "")}</t>`;
    return `<c${attributes}><is>${content}</is></c>`;
  }
  const formulaPart = formula === undefined ? "" : `<f>${escapeXml(formula)}</f>`;
  const valuePart = value === undefined ? "" : `<v>${escapeXml(value)}</v>`;
  return `<c${attributes}>${formulaPart}${valuePart}</c>`;
}

export function sharedStringsXml(strings) {
  const items = strings.map((value) => `<si><t xml:space="preserve">${escapeXml(value)}</t></si>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<sst xmlns="${XMLNS_MAIN}" count="${strings.length}" uniqueCount="${strings.length}">`
    + `${items}</sst>`;
}

export function defaultContentTypesXml(sheetCount, { workbookXmlPath = "xl/workbook.xml", sharedStrings = true, workbookType = CT_WORKBOOK, extra = "" } = {}) {
  const overrides = [
    `<Override PartName="/${escapeXml(workbookXmlPath)}" ContentType="${escapeXml(workbookType)}"/>`,
    ...Array.from({ length: sheetCount }, (_, index) => (
      `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${CT_WORKSHEET}"/>`
    ))
  ];
  if (sharedStrings) overrides.push(`<Override PartName="/xl/sharedStrings.xml" ContentType="${CT_SHARED_STRINGS}"/>`);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<Types xmlns="${XMLNS_CONTENT_TYPES}">`
    + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
    + `<Default Extension="xml" ContentType="application/xml"/>`
    + `${overrides.join("")}${extra}</Types>`;
}

export function defaultRootRelsXml(target = "xl/workbook.xml") {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<Relationships xmlns="${XMLNS_PKG_REL}">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${escapeXml(target)}"/>`
    + `</Relationships>`;
}

export function defaultWorkbookXml(sheets) {
  const items = sheets.map((sheet, index) => (
    `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"`
    + `${sheet.state ? ` state="${escapeXml(sheet.state)}"` : ""}/>`
  )).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<workbook xmlns="${XMLNS_MAIN}" xmlns:r="${XMLNS_REL}"><sheets>${items}</sheets></workbook>`;
}

export function defaultWorkbookRelsXml(sheets, { sharedStrings = true } = {}) {
  const items = sheets.map((sheet, index) => (
    `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${escapeXml(sheet.target ?? `worksheets/sheet${index + 1}.xml`)}"/>`
  ));
  if (sharedStrings) {
    items.push(`<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`);
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<Relationships xmlns="${XMLNS_PKG_REL}">${items.join("")}</Relationships>`;
}

export function buildXlsx({
  sheets = [{ name: "Sheet1", xml: worksheetXml() }],
  sharedStrings = [],
  sharedStringsRaw,
  contentTypesXml,
  workbookXml,
  workbookRelsXml,
  rootRelsXml,
  includeContentTypes = true,
  includeRootRels = true,
  includeWorkbook = true,
  includeWorkbookRels = true,
  includeSharedStrings = sharedStrings.length > 0 || sharedStringsRaw !== undefined,
  extraEntries = []
} = {}) {
  const entries = [];
  const sheetEntries = sheets.filter((sheet) => !sheet.omitPart);
  const hasSharedStrings = includeSharedStrings;
  if (includeContentTypes) {
    entries.push({
      name: "[Content_Types].xml",
      data: contentTypesXml ?? defaultContentTypesXml(sheets.length, { sharedStrings: hasSharedStrings })
    });
  }
  if (includeRootRels) {
    entries.push({ name: "_rels/.rels", data: rootRelsXml ?? defaultRootRelsXml() });
  }
  if (includeWorkbook) {
    entries.push({ name: "xl/workbook.xml", data: workbookXml ?? defaultWorkbookXml(sheets) });
  }
  if (includeWorkbookRels) {
    entries.push({
      name: "xl/_rels/workbook.xml.rels",
      data: workbookRelsXml ?? defaultWorkbookRelsXml(sheets, { sharedStrings: hasSharedStrings })
    });
  }
  for (const sheet of sheetEntries) {
    const index = sheets.indexOf(sheet);
    const entry = {
      name: sheet.path ?? `xl/worksheets/sheet${index + 1}.xml`,
      data: sheet.xml ?? worksheetXml()
    };
    if (sheet.declaredUncompressedSize !== undefined) entry.declaredUncompressedSize = sheet.declaredUncompressedSize;
    if (sheet.declaredCompressedSize !== undefined) entry.declaredCompressedSize = sheet.declaredCompressedSize;
    entries.push(entry);
  }
  if (hasSharedStrings) {
    entries.push({
      name: "xl/sharedStrings.xml",
      data: sharedStringsRaw ?? sharedStringsXml(sharedStrings)
    });
  }
  entries.push(...extraEntries);
  return buildZip(entries);
}
