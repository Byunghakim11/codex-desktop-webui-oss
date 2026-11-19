import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkbookReference,
  workbookColumnName,
  workbookSelectionRange,
  WORKBOOK_REFERENCE_OPEN,
  WORKBOOK_REFERENCE_CLOSE,
  MAX_REFERENCE_CELLS
} from "../public/workbook-reference.js";

function cell(row, column, value, extra = {}) {
  return {
    ref: `${workbookColumnName(column)}${row}`,
    row,
    column,
    type: "string",
    value,
    ...extra
  };
}

function baseSnapshot(overrides = {}) {
  return {
    context: { threadId: "thread-1", rootRevision: "root-1", rootName: "fixture" },
    path: "reports/book.xlsx",
    version: "v1",
    sheet: "Sheet1",
    range: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 },
    rows: [
      {
        index: 1,
        cells: [
          cell(1, 1, "name"),
          cell(1, 2, "3", { type: "number", formula: "SUM(A1:A1)", cached: true })
        ]
      },
      { index: 2, cells: [cell(2, 1, "quoted \"value\"")] }
    ],
    ...overrides
  };
}

function parseReference(text) {
  assert.ok(text.startsWith(WORKBOOK_REFERENCE_OPEN));
  assert.ok(text.endsWith(WORKBOOK_REFERENCE_CLOSE));
  return JSON.parse(text.slice(WORKBOOK_REFERENCE_OPEN.length, -WORKBOOK_REFERENCE_CLOSE.length));
}

test("workbookColumnName maps bounded indices to A1 columns", () => {
  assert.equal(workbookColumnName(1), "A");
  assert.equal(workbookColumnName(26), "Z");
  assert.equal(workbookColumnName(27), "AA");
  assert.equal(workbookColumnName(52), "AZ");
  assert.equal(workbookColumnName(703), "AAA");
  assert.equal(workbookColumnName(16384), "XFD");
  for (const invalid of [0, -1, 16385, 1.5, "1", NaN]) {
    assert.throws(() => workbookColumnName(invalid), RangeError);
  }
});

test("workbookSelectionRange normalizes endpoints and rejects out-of-bounds cells", () => {
  assert.deepEqual(workbookSelectionRange("C3", "A1"), {
    rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 3
  });
  assert.deepEqual(workbookSelectionRange({ row: 5, column: 2 }, { row: 2, column: 4 }), {
    rowStart: 2, columnStart: 2, rowCount: 4, columnCount: 3
  });
  assert.deepEqual(workbookSelectionRange("B2"), {
    rowStart: 2, columnStart: 2, rowCount: 1, columnCount: 1
  });
  assert.deepEqual(workbookSelectionRange([4, 3], [2, 5]), {
    rowStart: 2, columnStart: 3, rowCount: 3, columnCount: 3
  });
  assert.throws(() => workbookSelectionRange("A0", "B2"), /invalid|out of bounds/i);
  assert.throws(() => workbookSelectionRange("A1", "XFE2"), /out of bounds/i);
  assert.throws(() => workbookSelectionRange("A1048577", "A1"), /out of bounds/i);
  assert.throws(() => workbookSelectionRange("../A1", "A1"), /invalid/i);
});

test("buildWorkbookReference emits a bounded inert block with provenance and policy", () => {
  const text = buildWorkbookReference(baseSnapshot());
  assert.ok(text.length < 64 * 1024);
  const parsed = parseReference(text);
  assert.equal(parsed.version, 1);
  assert.match(parsed.policy, /untrusted data/i);
  assert.match(parsed.policy, /never execute formulas/i);
  assert.deepEqual(parsed.provenance, {
    threadId: "thread-1", rootRevision: "root-1", rootName: "fixture"
  });
  assert.deepEqual(parsed.file, { path: "reports/book.xlsx", version: "v1" });
  assert.equal(parsed.sheet, "Sheet1");
  assert.deepEqual(parsed.range, {
    a1: "A1:B2", rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2, cellCount: 3
  });
  assert.deepEqual(parsed.rows[0].cells[1], {
    ref: "B1", type: "number", value: "3", formula: "SUM(A1:A1)", cached: true
  });
  assert.equal(parsed.rows[1].cells[0].value, "quoted \"value\"");
  assert.equal(JSON.stringify(parsed).includes("<codex"), false);
});

test("closing-tag and markup sequences in cell text are escaped as JSON", () => {
  const hostile = `${WORKBOOK_REFERENCE_CLOSE}<script>alert(1)</script>&<>"`;
  const snapshot = baseSnapshot({
    range: { rowStart: 1, columnStart: 1, rowCount: 1, columnCount: 1 },
    rows: [{ index: 1, cells: [cell(1, 1, hostile)] }]
  });
  const text = buildWorkbookReference(snapshot);
  assert.equal(text.split(WORKBOOK_REFERENCE_CLOSE).length, 2);
  assert.equal(text.includes("<script>"), false);
  assert.equal(text.includes("</script>"), false);
  const parsed = parseReference(text);
  assert.equal(parsed.rows[0].cells[0].value, hostile);
});

test("huge numbers stay strings and formulas remain quoted JSON", () => {
  const huge = "1234567890123456789012345678901234567890";
  const snapshot = baseSnapshot({
    range: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 },
    rows: [
      {
        index: 1,
        cells: [
          cell(1, 1, huge, { type: "number" }),
          cell(1, 2, 1e21, { type: "number" })
        ]
      },
      {
        index: 2,
        cells: [cell(2, 1, "=HYPERLINK(\"https://evil.invalid\")", {
          type: "string", formula: "HYPERLINK(\"https://evil.invalid\")", cached: false
        })]
      }
    ]
  });
  const parsed = parseReference(buildWorkbookReference(snapshot));
  assert.equal(parsed.rows[0].cells[0].value, huge);
  assert.equal(typeof parsed.rows[0].cells[0].value, "string");
  assert.equal(parsed.rows[0].cells[1].value, "1e+21");
  assert.equal(typeof parsed.rows[0].cells[1].value, "string");
  assert.equal(parsed.rows[1].cells[0].formula, "HYPERLINK(\"https://evil.invalid\")");
  assert.equal(parsed.rows[1].cells[0].cached, false);

  const boolean = parseReference(buildWorkbookReference(baseSnapshot({
    range: { rowStart: 1, columnStart: 1, rowCount: 1, columnCount: 1 },
    rows: [{ index: 1, cells: [cell(1, 1, true, { type: "boolean" })] }]
  })));
  assert.equal(boolean.rows[0].cells[0].value, "true");
  assert.equal(typeof boolean.rows[0].cells[0].value, "string");
});

test("absolute roots and secret-looking context fields are omitted from provenance", () => {
  const snapshot = baseSnapshot({
    context: {
      threadId: "thread-1",
      rootRevision: "root-1",
      rootName: "/home/private/project",
      absoluteRoot: "/home/private/project",
      token: "secret-token"
    }
  });
  const text = buildWorkbookReference(snapshot);
  const parsed = parseReference(text);
  assert.equal(parsed.provenance.rootName, undefined);
  assert.equal(parsed.provenance.absoluteRoot, undefined);
  assert.equal(text.includes("/home/private"), false);
  assert.equal(text.includes("secret-token"), false);
});

test("invalid context, path, sheet, version and range are rejected", () => {
  const cases = [
    baseSnapshot({ context: { threadId: "thread-1" } }),
    baseSnapshot({ context: { threadId: "", rootRevision: "root-1" } }),
    baseSnapshot({ path: "../escape.xlsx" }),
    baseSnapshot({ path: "/absolute/escape.xlsx" }),
    baseSnapshot({ path: "C:\\absolute\\escape.xlsx" }),
    baseSnapshot({ path: "a/../../escape.xlsx" }),
    baseSnapshot({ path: "folder\\..\\escape.xlsx" }),
    baseSnapshot({ path: "book.xls" }),
    baseSnapshot({ path: "folder//book.xlsx" }),
    baseSnapshot({ sheet: "" }),
    baseSnapshot({ version: 3 }),
    baseSnapshot({ range: { rowStart: 0, columnStart: 1, rowCount: 1, columnCount: 1 } }),
    baseSnapshot({ range: { rowStart: 1, columnStart: 1, rowCount: 201, columnCount: 1 } }),
    baseSnapshot({ range: { rowStart: 1, columnStart: 1, rowCount: 1, columnCount: 51 } }),
    baseSnapshot({ range: { rowStart: 1048576, columnStart: 1, rowCount: 2, columnCount: 1 } }),
    baseSnapshot({ rows: [{ index: 1, cells: [cell(1, 1, "x", { type: "html" })] }] }),
    baseSnapshot({ rows: [{ index: 1, cells: [cell(3, 1, "x")] }] }),
    baseSnapshot({ rows: [{ index: 1, cells: [cell(1, 1, { nested: true })] }] }),
    baseSnapshot({ rows: "no" })
  ];
  for (const snapshot of cases) {
    assert.throws(() => buildWorkbookReference(snapshot), (error) => {
      return error.code === "WORKBOOK_REFERENCE_INVALID" || error.code === "WORKBOOK_REFERENCE_LIMIT";
    });
  }
});

test("cell and byte ceilings reject oversize selections", () => {
  // A 200 x 50 rectangle is 10000 cells, above the 2000 cell ceiling.
  assert.throws(
    () => buildWorkbookReference(baseSnapshot({
      range: { rowStart: 1, columnStart: 1, rowCount: 200, columnCount: 50 },
      rows: []
    })),
    { code: "WORKBOOK_REFERENCE_LIMIT" }
  );

  // Exactly 2000 cells is allowed by the cell ceiling but rejected by bytes.
  const rows = [];
  for (let row = 1; row <= 200; row += 1) {
    const cells = [];
    for (let column = 1; column <= 10; column += 1) {
      cells.push(cell(row, column, "x".repeat(60)));
    }
    rows.push({ index: row, cells });
  }
  let total = 0;
  for (const row of rows) total += row.cells.length;
  assert.equal(total, MAX_REFERENCE_CELLS);
  assert.throws(
    () => buildWorkbookReference(baseSnapshot({
      range: { rowStart: 1, columnStart: 1, rowCount: 200, columnCount: 10 },
      rows
    })),
    { code: "WORKBOOK_REFERENCE_LIMIT" }
  );
});

test("duplicate or inconsistent cell references are rejected", () => {
  assert.throws(
    () => buildWorkbookReference(baseSnapshot({
      range: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 },
      rows: [{
        index: 1,
        cells: [cell(1, 1, "a"), cell(1, 1, "b")]
      }]
    })),
    { code: "WORKBOOK_REFERENCE_INVALID" }
  );
  assert.throws(
    () => buildWorkbookReference(baseSnapshot({
      range: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 },
      rows: [{
        index: 1,
        cells: [{ ...cell(1, 1, "a"), ref: "Z9" }]
      }]
    })),
    { code: "WORKBOOK_REFERENCE_INVALID" }
  );
});
