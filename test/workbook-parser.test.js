import assert from "node:assert/strict";
import test from "node:test";
import { WORKBOOK_LIMITS, parseWorkbook } from "../server/workbook-parser.js";
import {
  buildXlsx,
  buildZip,
  cellXml,
  defaultContentTypesXml,
  defaultRootRelsXml,
  defaultWorkbookRelsXml,
  rowXml,
  sharedStringsXml,
  worksheetXml
} from "../test-support/workbook-fixture.js";

const RICH_STRINGS = [
  "Shared Alpha",
  "Unused",
  "Shared Gamma"
];

function richWorkbook() {
  const sheetData = [
    rowXml(1, cellXml("A1", { type: "s", value: "0" })),
    rowXml(2, cellXml("B2", { value: "123.4500" })),
    rowXml(3, cellXml("C3", { type: "b", value: "1" })),
    rowXml(4, cellXml("D4", { type: "e", value: "#DIV/0!" })),
    rowXml(5, cellXml("E5", { formula: "A1+B2", value: "42" })),
    rowXml(6, cellXml("F6", { inlineRaw: "<r><t>Rich</t></r><r><t> Inline</t></r>" })),
    rowXml(7, cellXml("G7", { formula: "NOW()" })),
    rowXml(8, cellXml("H8", { type: "d", value: "2024-01-02T03:04:05Z" })),
    rowXml(9, cellXml("I9", { type: "str", formula: "CONCAT(\"a\",\"b\")", value: "ab" }))
  ].join("");
  const sharedStringsRaw = `<?xml version="1.0" encoding="UTF-8"?>`
    + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">`
    + `<si><r><t>Rich</t></r><r><t> Shared</t></r></si>`
    + `<si><t>Unused</t></si>`
    + `<si><t>Shared Gamma</t></si></sst>`;
  return buildXlsx({
    sheets: [
      { name: "Data", xml: worksheetXml({ dimension: "A1:XFD1048576", sheetData }) },
      { name: "Hidden Sheet", state: "hidden", xml: worksheetXml({ sheetData: rowXml(1, cellXml("A1", { value: "7" })) }) }
    ],
    sharedStringsRaw
  });
}

function cellAt(result, ref) {
  for (const row of result.rows) {
    for (const cell of row.cells) {
      if (cell.ref === ref) return cell;
    }
  }
  return null;
}

function codedError(code) {
  return (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    assert.equal(typeof error.message, "string");
    assert.ok(!/[<>]/.test(error.message), "coded errors must not include raw XML");
    return true;
  };
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, codedError(code));
}

test("WORKBOOK_LIMITS exposes the production bounds", () => {
  assert.equal(WORKBOOK_LIMITS.maxSheets, 100);
  assert.equal(WORKBOOK_LIMITS.maxCompressedBytes, 25 * 1024 * 1024);
  assert.equal(WORKBOOK_LIMITS.maxTotalInflatedBytes, 100 * 1024 * 1024);
  assert.equal(WORKBOOK_LIMITS.maxEntries, 2048);
  assert.equal(WORKBOOK_LIMITS.maxPartBytes, 10 * 1024 * 1024);
  assert.equal(WORKBOOK_LIMITS.maxSharedStrings, 100000);
  assert.equal(WORKBOOK_LIMITS.maxSharedStringsBytes, 8 * 1024 * 1024);
  assert.equal(WORKBOOK_LIMITS.maxXmlTokens, 1000000);
  assert.equal(WORKBOOK_LIMITS.maxCellTextChars, 32768);
  assert.equal(WORKBOOK_LIMITS.maxVisitedCells, 500000);
  assert.equal(WORKBOOK_LIMITS.maxOutputBytes, 512 * 1024);
  assert.equal(WORKBOOK_LIMITS.maxRowCount, 200);
  assert.equal(WORKBOOK_LIMITS.maxColumnCount, 50);
});

test("parses sparse worksheet with huge declared dimension without allocating it", async () => {
  const result = await parseWorkbook(richWorkbook());
  assert.equal(result.kind, "workbook");
  assert.equal(result.sheet, "Data");
  assert.deepEqual(result.sheets, [
    { name: "Data", visibility: "visible" },
    { name: "Hidden Sheet", visibility: "hidden" }
  ]);
  assert.equal(result.rowStart, 1);
  assert.equal(result.columnStart, 1);
  assert.equal(result.rowCount, 100);
  assert.equal(result.columnCount, 30);
  assert.equal(result.hasMoreRows, true);
  assert.equal(result.hasMoreColumns, true);
  assert.deepEqual(result.warnings, ["Date cells are returned as raw values without date conversion."]);
  assert.deepEqual(result.rows.map((row) => row.index), [1, 2, 3, 4, 5, 6, 7, 8, 9]);

  assert.deepEqual(cellAt(result, "A1"), {
    ref: "A1", row: 1, column: 1, type: "sharedString", value: "Rich Shared", cached: false
  });
  assert.deepEqual(cellAt(result, "B2"), {
    ref: "B2", row: 2, column: 2, type: "number", value: "123.4500", cached: false
  });
  assert.deepEqual(cellAt(result, "C3"), {
    ref: "C3", row: 3, column: 3, type: "boolean", value: true, cached: false
  });
  assert.deepEqual(cellAt(result, "D4"), {
    ref: "D4", row: 4, column: 4, type: "error", value: "#DIV/0!", cached: false
  });
  assert.deepEqual(cellAt(result, "E5"), {
    ref: "E5", row: 5, column: 5, type: "number", value: "42", formula: "A1+B2", cached: true
  });
  assert.deepEqual(cellAt(result, "F6"), {
    ref: "F6", row: 6, column: 6, type: "inlineString", value: "Rich Inline", cached: false
  });
  assert.deepEqual(cellAt(result, "G7"), {
    ref: "G7", row: 7, column: 7, type: "number", value: null, formula: "NOW()", cached: false
  });
  const dateCell = cellAt(result, "H8");
  assert.equal(dateCell.type, "date");
  assert.equal(dateCell.value, "2024-01-02T03:04:05Z");
  assert.ok(dateCell.warning.includes("raw"), "date warning must be honest about raw values");
  assert.deepEqual(cellAt(result, "I9"), {
    ref: "I9", row: 9, column: 9, type: "string", value: "ab", formula: "CONCAT(\"a\",\"b\")", cached: true
  });
});

test("returns only selected page cells but reports more rows and columns", async () => {
  const sheetData = [
    rowXml(1, cellXml("A1", { value: "1" })),
    rowXml(2, cellXml("B2", { value: "2" })),
    rowXml(3, cellXml("C3", { value: "3" })),
    rowXml(4, cellXml("D4", { value: "4" })),
    rowXml(10, cellXml("E10", { value: "10" }))
  ].join("");
  const bytes = buildXlsx({
    sheets: [{ name: "Page", xml: worksheetXml({ dimension: "A1:Z100", sheetData }) }]
  });
  const result = await parseWorkbook(bytes, {
    sheet: "Page", rowStart: 2, columnStart: 2, rowCount: 2, columnCount: 2
  });
  assert.equal(result.sheet, "Page");
  assert.equal(result.rowStart, 2);
  assert.equal(result.columnStart, 2);
  assert.equal(result.rowCount, 2);
  assert.equal(result.columnCount, 2);
  assert.deepEqual(result.rows.map((row) => row.index), [2, 3]);
  assert.deepEqual(result.rows.flatMap((row) => row.cells.map((cell) => cell.ref)), ["B2", "C3"]);
  assert.equal(result.hasMoreRows, true);
  assert.equal(result.hasMoreColumns, true);
});

test("selects hidden sheet by name and validates sheet names", async () => {
  const bytes = richWorkbook();
  const hidden = await parseWorkbook(bytes, { sheet: "Hidden Sheet" });
  assert.equal(hidden.sheet, "Hidden Sheet");
  assert.equal(cellAt(hidden, "A1").value, "7");
  await rejectsWith(parseWorkbook(bytes, { sheet: "Missing" }), "WORKBOOK_INVALID");
  await rejectsWith(parseWorkbook(bytes, { sheet: "" }), "WORKBOOK_INVALID");
});

test("keeps date-style numeric serials raw and warns instead of converting them", async () => {
  const bytes = buildXlsx({
    sheets: [{
      name: "Dates",
      xml: worksheetXml({ sheetData: rowXml(2, cellXml("B2", { value: "45000", style: "1" })) })
    }]
  });
  const result = await parseWorkbook(bytes);
  assert.deepEqual(cellAt(result, "B2"), {
    ref: "B2",
    row: 2,
    column: 2,
    type: "number",
    value: "45000",
    cached: false,
    warning: "Numeric cell formatting (including possible dates) is returned as raw values without conversion."
  });
  assert.deepEqual(result.warnings, [cellAt(result, "B2").warning]);
});

test("derives missing row and cell references without trusting external input", async () => {
  const bytes = buildXlsx({
    sheets: [{
      name: "Derived",
      xml: worksheetXml({ sheetData: "<row><c><v>1</v></c><c><v>2</v></c></row>" })
    }]
  });
  const result = await parseWorkbook(bytes);
  assert.deepEqual(result.rows, [{
    index: 1,
    cells: [
      { ref: "A1", row: 1, column: 1, type: "number", value: "1", cached: false },
      { ref: "B1", row: 1, column: 2, type: "number", value: "2", cached: false }
    ]
  }]);
});

test("rejects invalid request shapes and bounds without accepting paths", async () => {
  const bytes = richWorkbook();
  const badRequests = [
    { rowStart: 0 },
    { columnStart: 0 },
    { rowStart: 1.5 },
    { rowCount: 201 },
    { columnCount: 51 },
    { rowCount: 1.5 },
    { rowStart: "1" },
    { sheet: 7 }
  ];
  for (const request of badRequests) {
    await rejectsWith(parseWorkbook(bytes, request), "WORKBOOK_INVALID");
  }
  await rejectsWith(parseWorkbook("/tmp/not-a-buffer.xlsx"), "WORKBOOK_INVALID");
  await rejectsWith(parseWorkbook(Buffer.from("/tmp/not-a-buffer.xlsx")), "WORKBOOK_INVALID");
  await rejectsWith(parseWorkbook(bytes, null), "WORKBOOK_INVALID");

  const arrayResult = await parseWorkbook(new Uint8Array(bytes));
  assert.equal(arrayResult.kind, "workbook");
});

test("rejects malformed ZIP containers and malformed XML", async () => {
  await rejectsWith(parseWorkbook(Buffer.from("definitely not a zip file")), "WORKBOOK_INVALID");
  const malformed = buildXlsx({
    sheets: [{ name: "Bad", xml: worksheetXml({ sheetData: "<row r=\"1\"><c r=\"A1\"><v>1</v>" }) }]
  });
  await rejectsWith(parseWorkbook(malformed), "WORKBOOK_INVALID");
});

test("rejects duplicate, traversal, symlink and unsafe archive entries", async () => {
  const duplicate = buildXlsx({ extraEntries: [{ name: "xl/workbook.xml", data: "duplicate" }] });
  await rejectsWith(parseWorkbook(duplicate), "WORKBOOK_INVALID");

  const traversal = buildXlsx({ extraEntries: [{ name: "../escape.xml", data: "x" }] });
  await rejectsWith(parseWorkbook(traversal), "WORKBOOK_INVALID");

  const absolute = buildXlsx({ extraEntries: [{ name: "/escape.xml", data: "x" }] });
  await rejectsWith(parseWorkbook(absolute), "WORKBOOK_INVALID");

  const symlink = buildXlsx({
    extraEntries: [{ name: "xl/link", data: "target", externalFileAttributes: (0o120777 << 16) >>> 0 }]
  });
  await rejectsWith(parseWorkbook(symlink), "WORKBOOK_INVALID");
});

test("rejects DOCTYPE, entity and malicious external relationships", async () => {
  const dtd = buildXlsx({
    sheets: [{
      name: "Bad",
      xml: `<!DOCTYPE worksheet [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>`
        + worksheetXml({ sheetData: rowXml(1, cellXml("A1", { inline: "&xxe;" })) })
    }]
  });
  await rejectsWith(parseWorkbook(dtd), "WORKBOOK_INVALID");

  const entity = buildXlsx({
    sharedStringsRaw: `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>&xxe;</t></si></sst>`
  });
  await rejectsWith(parseWorkbook(entity), "WORKBOOK_INVALID");

  const external = buildXlsx({
    workbookRelsXml: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="http://evil.example/sheet.xml" TargetMode="External"/>`
      + `</Relationships>`
  });
  await rejectsWith(parseWorkbook(external), "WORKBOOK_UNSUPPORTED");

  const externalRoot = buildXlsx({
    rootRelsXml: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="http://evil.example/workbook.xml" TargetMode="External"/>`
      + `</Relationships>`
  });
  await rejectsWith(parseWorkbook(externalRoot), "WORKBOOK_UNSUPPORTED");

  const traversalRel = buildXlsx({
    workbookRelsXml: defaultWorkbookRelsXml([{ name: "Sheet1", target: "../escape.xml" }], { sharedStrings: false })
  });
  await rejectsWith(parseWorkbook(traversalRel), "WORKBOOK_INVALID");
});

test("rejects encrypted entries and unsupported compression methods", async () => {
  const encrypted = buildXlsx({ extraEntries: [{ name: "xl/secret.bin", data: "secret", encrypted: true }] });
  await rejectsWith(parseWorkbook(encrypted), "WORKBOOK_UNSUPPORTED");

  const unsupported = buildXlsx({ extraEntries: [{ name: "xl/secret.bin", data: "secret", method: 12 }] });
  await rejectsWith(parseWorkbook(unsupported), "WORKBOOK_UNSUPPORTED");
});

test("rejects macro-enabled workbook content types rather than claiming .xlsm support", async () => {
  const bytes = buildXlsx({
    contentTypesXml: defaultContentTypesXml(1, {
      workbookType: "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
      sharedStrings: false
    })
  });
  await rejectsWith(parseWorkbook(bytes), "WORKBOOK_UNSUPPORTED");
});

test("rejects missing Content_Types, workbook, workbook rels and sheet parts", async () => {
  await rejectsWith(parseWorkbook(buildXlsx({ includeContentTypes: false })), "WORKBOOK_UNSUPPORTED");
  await rejectsWith(parseWorkbook(buildXlsx({ includeWorkbook: false })), "WORKBOOK_UNSUPPORTED");
  await rejectsWith(parseWorkbook(buildXlsx({ includeWorkbookRels: false })), "WORKBOOK_UNSUPPORTED");
  await rejectsWith(parseWorkbook(buildXlsx({ sheets: [{ name: "Gone", omitPart: true }] })), "WORKBOOK_UNSUPPORTED");
});

test("ignores hyperlinks, external workbook links and macro payloads without visiting them", async () => {
  const sheetData = rowXml(1, cellXml("A1", { value: "1" }));
  const bytes = buildXlsx({
    sheets: [{
      name: "Links",
      xml: worksheetXml({
        sheetData,
        extra: `<hyperlinks><hyperlink ref="A1" r:id="rId1"/></hyperlinks>`
      })
    }],
    extraEntries: [
      { name: "xl/worksheets/_rels/sheet1.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="http://evil.example/" TargetMode="External"/></Relationships>` },
      { name: "xl/externalLinks/externalLink1.xml", data: "<?xml version=\"1.0\"?><externalLink/>" },
      { name: "xl/vbaProject.bin", data: "macro bytes that must never execute" }
    ]
  });
  const result = await parseWorkbook(bytes);
  assert.equal(result.sheet, "Links");
  assert.equal(cellAt(result, "A1").value, "1");
});

test("enforces declared total inflated bomb limits before reading payloads", async () => {
  const bomb = buildZip([
    { name: "a.bin", data: "small", declaredUncompressedSize: 2000 },
    { name: "b.bin", data: "small", declaredUncompressedSize: 2000 }
  ]);
  await rejectsWith(parseWorkbook(bomb, {}, { limits: { maxTotalInflatedBytes: 3000 } }), "WORKBOOK_LIMIT");
});

test("enforces actual per-part inflation during streaming", async () => {
  const inflated = "x".repeat(5000);
  const bytes = buildXlsx({
    sheets: [{
      name: "Bomb",
      xml: worksheetXml({ sheetData: rowXml(1, cellXml("A1", { inline: inflated })) }),
      declaredUncompressedSize: 20
    }]
  });
  await rejectsWith(parseWorkbook(bytes, {}, { limits: { maxPartBytes: 1000 } }), "WORKBOOK_LIMIT");
});

test("bounds archive entries, compressed input and XML tokens", async () => {
  const bytes = richWorkbook();
  await rejectsWith(parseWorkbook(bytes, {}, { limits: { maxEntries: 2 } }), "WORKBOOK_LIMIT");
  await rejectsWith(parseWorkbook(bytes, {}, { limits: { maxCompressedBytes: 16 } }), "WORKBOOK_LIMIT");
  await rejectsWith(parseWorkbook(bytes, {}, { limits: { maxXmlTokens: 5 } }), "WORKBOOK_LIMIT");
});

test("enforces shared string count and text byte caps", async () => {
  const bytes = buildXlsx({ sharedStrings: ["one", "two", "three"] });
  await rejectsWith(parseWorkbook(bytes, {}, { limits: { maxSharedStrings: 2 } }), "WORKBOOK_LIMIT");
  await rejectsWith(parseWorkbook(bytes, {}, { limits: { maxSharedStringsBytes: 5 } }), "WORKBOOK_LIMIT");
});

test("enforces visited-cell, cell-text and returned-output caps", async () => {
  const manyCells = [1, 2, 3, 4, 5].map((row) => rowXml(row, cellXml(`A${row}`, { value: String(row) }))).join("");
  const manyBytes = buildXlsx({ sheets: [{ name: "Cells", xml: worksheetXml({ sheetData: manyCells }) }] });
  await rejectsWith(parseWorkbook(manyBytes, {}, { limits: { maxVisitedCells: 3 } }), "WORKBOOK_LIMIT");

  const longText = "z".repeat(400);
  const longBytes = buildXlsx({
    sheets: [{ name: "Text", xml: worksheetXml({ sheetData: rowXml(1, cellXml("A1", { inline: longText })) }) }]
  });
  await rejectsWith(parseWorkbook(longBytes, {}, { limits: { maxCellTextChars: 10 } }), "WORKBOOK_LIMIT");
  await rejectsWith(parseWorkbook(longBytes, {}, { limits: { maxOutputBytes: 300 } }), "WORKBOOK_LIMIT");
});

test("rejects invalid shared string indexes", async () => {
  const bytes = buildXlsx({
    sharedStrings: ["only"],
    sheets: [{ name: "S", xml: worksheetXml({ sheetData: rowXml(1, cellXml("A1", { type: "s", value: "9" })) }) }]
  });
  await rejectsWith(parseWorkbook(bytes), "WORKBOOK_INVALID");
});

test("supports cancellation with ABORTED", async () => {
  const bytes = richWorkbook();
  const preAborted = new AbortController();
  preAborted.abort();
  await rejectsWith(parseWorkbook(bytes, {}, { signal: preAborted.signal }), "ABORTED");

  const controller = new AbortController();
  const promise = parseWorkbook(bytes, {}, { signal: controller.signal });
  controller.abort();
  await rejectsWith(promise, "ABORTED");
});

test("limit overrides can lower but cannot raise production limits", async () => {
  const sheets = Array.from({ length: 101 }, (_, index) => ({ name: `Sheet${index + 1}` }));
  const bytes = buildXlsx({ sheets });
  await rejectsWith(
    parseWorkbook(bytes, {}, { limits: { maxSheets: 1000, maxRowCount: 1000, maxColumnCount: 1000 } }),
    "WORKBOOK_LIMIT"
  );
});
