import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbookPreview } from "../public/workbook-preview.js";
import { workbookColumnName } from "../public/workbook-reference.js";
import { workbookMessages } from "../public/workbook-messages.js";

// ---------------------------------------------------------------------------
// Bounded fake DOM. No browsing context, no navigation, no network.
// ---------------------------------------------------------------------------
function fakeDocument() {
  const doc = { activeElement: null };
  doc.createElement = (tag) => fakeElement(tag, doc);
  return doc;
}

function fakeElement(tag, doc) {
  const attributes = new Map();
  const listeners = new Map();
  const element = {
    tagName: String(tag).toUpperCase(),
    localName: String(tag).toLowerCase(),
    ownerDocument: doc,
    children: [],
    parentNode: null,
    textContent: "",
    value: "",
    disabled: false,
    selected: false,
    type: "",
    min: "",
    max: "",
    step: "",
    inputMode: "",
    className: "",
    style: {},
    setAttribute(name, value) {
      attributes.set(String(name), String(value));
    },
    getAttribute(name) {
      const key = String(name);
      return attributes.has(key) ? attributes.get(key) : null;
    },
    hasAttribute(name) {
      return attributes.has(String(name));
    },
    removeAttribute(name) {
      attributes.delete(String(name));
    },
    append(...nodes) {
      for (const child of nodes) {
        if (!child) continue;
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = element;
        element.children.push(child);
      }
    },
    appendChild(child) {
      element.append(child);
      return child;
    },
    removeChild(child) {
      const index = element.children.indexOf(child);
      if (index >= 0) element.children.splice(index, 1);
      if (child.parentNode === element) child.parentNode = null;
    },
    replaceChildren(...nodes) {
      for (const child of [...element.children]) child.parentNode = null;
      element.children = [];
      element.append(...nodes);
    },
    remove() {
      element.parentNode?.removeChild(element);
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry !== handler));
    },
    dispatch(type, extra = {}) {
      const event = {
        type,
        target: element,
        currentTarget: element,
        shiftKey: false,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true;
        },
        ...extra
      };
      for (const handler of [...(listeners.get(type) || [])]) handler(event);
      return event;
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    focus() {
      doc.activeElement = element;
    },
    click() {
      element.dispatch("click");
    }
  };
  return element;
}

function descendants(node) {
  const output = [];
  for (const child of node.children || []) output.push(child, ...descendants(child));
  return output;
}
function find(node, predicate) {
  return descendants(node).find(predicate);
}
function byAttr(node, name, value) {
  return find(node, (candidate) => candidate.getAttribute(name) === value);
}
function textOf(node) {
  return descendants(node).map((child) => child.textContent).filter(Boolean).join("\n");
}
function statusOf(container) {
  return find(container, (candidate) => candidate.getAttribute("role") === "status");
}
function gridOf(container) {
  return find(container, (candidate) => candidate.getAttribute("role") === "grid");
}
function detailsOf(container) {
  return find(container, (candidate) => candidate.className === "workbook-details");
}
function buttonOf(container, key) {
  return byAttr(container, "data-label-key", key);
}
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}
async function settle() {
  for (let index = 0; index < 4; index += 1) await flush();
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Synthetic pages. Never real user workbook content.
// ---------------------------------------------------------------------------
const CONTEXT = Object.freeze({ threadId: "thread-1", rootRevision: "root-1", rootName: "fixture" });

function wcell(row, column, value, extra = {}) {
  return {
    ref: `${workbookColumnName(column)}${row}`,
    row,
    column,
    type: "string",
    value,
    ...extra
  };
}
function rowsOf(cells) {
  const map = new Map();
  for (const entry of cells) {
    if (!map.has(entry.row)) map.set(entry.row, { index: entry.row, cells: [] });
    map.get(entry.row).cells.push(entry);
  }
  return [...map.values()];
}
function makePage(options = {}) {
  const rowStart = options.rowStart ?? 1;
  const columnStart = options.columnStart ?? 1;
  const rowCount = options.rowCount ?? 3;
  const columnCount = options.columnCount ?? 3;
  const sheets = options.sheets ?? [{ name: "Sheet1", visibility: "visible" }];
  return {
    kind: "workbook",
    context: options.context ?? { ...CONTEXT },
    path: options.path ?? "reports/book.xlsx",
    name: options.name ?? "book.xlsx",
    size: options.size ?? 1234,
    version: options.version ?? "v1",
    sheets,
    sheet: options.sheet ?? sheets[0].name,
    rows: options.rows ?? [],
    rowStart,
    columnStart,
    rowCount,
    columnCount,
    hasMoreRows: options.hasMoreRows ?? false,
    hasMoreColumns: options.hasMoreColumns ?? false,
    warnings: options.warnings ?? []
  };
}
function pageFor(request, extra = {}) {
  return makePage({
    sheet: request.sheet,
    rowStart: request.rowStart,
    columnStart: request.columnStart,
    rowCount: request.rowCount,
    columnCount: request.columnCount,
    ...extra
  });
}
function mount({ page, loadPage, onReference, t, signal } = {}) {
  const document = fakeDocument();
  const container = document.createElement("div");
  const preview = createWorkbookPreview({
    container,
    document,
    t,
    loadPage: loadPage ?? (async () => {
      throw new Error("unexpected loadPage call");
    }),
    onReference,
    signal
  });
  if (page) preview.show(page);
  return { document, container, preview };
}
function clickCell(container, ref, options = {}) {
  const grid = gridOf(container);
  const cell = byAttr(grid, "data-ref", ref);
  assert.ok(cell, `expected rendered cell ${ref}`);
  grid.dispatch("click", { target: cell, shiftKey: Boolean(options.shiftKey) });
  return cell;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test("workbook message bundles keep matching en/ko keys and placeholders", () => {
  const en = Object.keys(workbookMessages.en).sort();
  const ko = Object.keys(workbookMessages.ko).sort();
  assert.deepEqual(en, ko);
  assert.equal(Object.keys(workbookMessages).sort().join(","), "en,ko");
  for (const key of en) {
    assert.equal(/\{\w+\}/.test(workbookMessages.ko[key]), /\{\w+\}/.test(workbookMessages.en[key]));
  }
});

test("renders workbook strings as inert text and distinguishes cached formulas, dates and huge numbers", () => {
  const page = makePage({
    rowCount: 2,
    columnCount: 2,
    rows: rowsOf([
      wcell(1, 1, "<script>alert('x')</script>", { type: "inlineString" }),
      wcell(1, 2, "3", { type: "number", formula: "SUM(A1:A1)", cached: true }),
      wcell(2, 1, "2024-01-02", { type: "date" }),
      wcell(2, 2, "123456789012345678901234", { type: "number" })
    ])
  });
  const { container, document, preview } = mount({ page });
  assert.equal(preview.getState().sheet, "Sheet1");
  const grid = gridOf(container);
  assert.equal(byAttr(grid, "data-ref", "A1").textContent, "<script>alert('x')</script>");
  assert.equal(descendants(container).some((candidate) => candidate.tagName === "SCRIPT"), false);
  assert.equal(descendants(container).some((candidate) => candidate.tagName === "A"), false);
  assert.equal(descendants(container).some((candidate) => candidate.hasAttribute("href")), false);

  clickCell(container, "A1");
  assert.match(textOf(detailsOf(container)), /Range: A1/);
  assert.match(textOf(detailsOf(container)), /<script>alert\('x'\)<\/script>/);
  assert.equal(document.activeElement, gridOf(container));

  clickCell(container, "B1");
  const formulaDetails = textOf(detailsOf(container));
  assert.match(formulaDetails, /Formula \(untrusted text\): SUM\(A1:A1\)/);
  assert.match(formulaDetails, /Cached result: 3/);

  clickCell(container, "A2");
  assert.match(textOf(detailsOf(container)), /Date values are shown as raw text without conversion\./);

  clickCell(container, "B2");
  assert.match(textOf(detailsOf(container)), /Large numbers are shown as text/);

  const uncached = makePage({
    rowCount: 1,
    columnCount: 1,
    rows: rowsOf([wcell(1, 1, "", { type: "number", formula: "NOW()", cached: false })])
  });
  const second = mount({ page: uncached });
  clickCell(second.container, "A1");
  assert.match(textOf(detailsOf(second.container)), /No cached result/);
});

test("labels hidden sheets and ignores out-of-order sheet responses", async () => {
  const sheets = [
    { name: "Visible", visibility: "visible" },
    { name: "Hidden", visibility: "hidden" }
  ];
  const page = makePage({
    sheets,
    sheet: "Visible",
    rowCount: 2,
    columnCount: 2,
    rows: rowsOf([wcell(1, 1, "visible-value")])
  });
  const calls = [];
  const loadPage = (request, signal) => {
    const pending = deferred();
    calls.push({ request, signal, pending });
    return pending.promise;
  };
  const { container, preview } = mount({ page, loadPage });

  const select = find(container, (candidate) => candidate.tagName === "SELECT");
  const hiddenOption = byAttr(select, "data-sheet-name", "Hidden");
  assert.equal(hiddenOption.textContent, "Hidden (hidden)");

  select.value = "Hidden";
  select.dispatch("change");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.sheet, "Hidden");
  assert.equal(calls[0].request.rowStart, 1);
  assert.equal(calls[0].request.columnStart, 1);
  assert.equal(calls[0].request.version, "v1");
  assert.equal(calls[0].request.threadId, "thread-1");
  assert.equal(calls[0].request.rootRevision, "root-1");
  assert.equal(calls[0].request.path, "reports/book.xlsx");

  const selectAgain = find(container, (candidate) => candidate.tagName === "SELECT");
  selectAgain.value = "Visible";
  selectAgain.dispatch("change");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, true);

  calls[1].pending.resolve(pageFor(calls[1].request, {
    sheets,
    rows: rowsOf([wcell(1, 1, "new-visible")])
  }));
  await settle();
  assert.equal(preview.getState().sheet, "Visible");
  assert.equal(byAttr(gridOf(container), "data-ref", "A1").textContent, "new-visible");

  calls[0].pending.resolve(pageFor(calls[0].request, {
    sheets,
    rows: rowsOf([wcell(1, 1, "stale-hidden")])
  }));
  await settle();
  assert.equal(preview.getState().sheet, "Visible");
  assert.equal(byAttr(gridOf(container), "data-ref", "A1").textContent, "new-visible");
});

test("pages rows and columns and jumps through editable start inputs", async () => {
  const page = makePage({
    rowStart: 1,
    columnStart: 1,
    rowCount: 2,
    columnCount: 2,
    hasMoreRows: true,
    hasMoreColumns: true,
    rows: rowsOf([wcell(1, 1, "top-left")])
  });
  const calls = [];
  const loadPage = async (request) => {
    calls.push(request);
    return pageFor(request, { hasMoreRows: true, hasMoreColumns: true });
  };
  const { container, preview } = mount({ page, loadPage });

  buttonOf(container, "nextRows").dispatch("click");
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rowStart, 3);
  assert.equal(preview.getState().page.rowStart, 3);

  const startRow = find(container, (candidate) => candidate.getAttribute("aria-label") === "Start row");
  startRow.value = "10";
  startRow.dispatch("change");
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].rowStart, 10);

  const startColumn = find(container, (candidate) => candidate.getAttribute("aria-label") === "Start column");
  startColumn.value = "0";
  startColumn.dispatch("change");
  assert.equal(calls.length, 2);
  assert.equal(startColumn.getAttribute("aria-invalid"), "true");
  assert.match(statusOf(container).textContent, /valid start row and column/);
});

test("supports click, shift-click and keyboard selection with grid aria", () => {
  const page = makePage({ rowCount: 3, columnCount: 3 });
  const { container, document, preview } = mount({ page });
  const grid = gridOf(container);
  assert.equal(grid.getAttribute("role"), "grid");
  assert.equal(grid.getAttribute("tabindex"), "0");
  assert.equal(byAttr(grid, "data-ref", "A1").getAttribute("role"), "gridcell");

  clickCell(container, "A1");
  assert.deepEqual(preview.getState().activeCell, { row: 1, column: 1 });
  assert.deepEqual(preview.getState().range, { rowStart: 1, columnStart: 1, rowCount: 1, columnCount: 1 });
  assert.equal(byAttr(grid, "data-ref", "A1").getAttribute("aria-selected"), "true");

  clickCell(container, "C3", { shiftKey: true });
  assert.deepEqual(preview.getState().range, { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 3 });
  assert.equal(preview.getState().a1, "A1:C3");
  for (const ref of ["A1", "B2", "C3"]) {
    assert.equal(byAttr(grid, "data-ref", ref).getAttribute("aria-selected"), "true");
  }

  clickCell(container, "B2");
  assert.deepEqual(preview.getState().activeCell, { row: 2, column: 2 });
  grid.dispatch("keydown", { key: "ArrowRight" });
  assert.deepEqual(preview.getState().activeCell, { row: 2, column: 3 });
  assert.deepEqual(preview.getState().range, { rowStart: 2, columnStart: 3, rowCount: 1, columnCount: 1 });

  grid.dispatch("keydown", { key: "ArrowDown", shiftKey: true });
  assert.deepEqual(preview.getState().range, { rowStart: 2, columnStart: 3, rowCount: 2, columnCount: 1 });
  assert.equal(preview.getState().a1, "C2:C3");
  const active = byAttr(gridOf(container), "data-ref", "C3");
  assert.equal(gridOf(container).getAttribute("aria-activedescendant"), active.getAttribute("id"));

  grid.dispatch("keydown", { key: "ArrowRight" });
  assert.deepEqual(preview.getState().activeCell, { row: 3, column: 3 });
  assert.equal(document.activeElement, gridOf(container));
});

test("insertion reloads the exact range, verifies identity and performs no network", async (t) => {
  const spies = spyGlobals();
  t.after(spies.restore);
  const calls = [];
  const references = [];
  const loadPage = async (request, signal) => {
    calls.push({ request, signal });
    return pageFor(request, {
      rows: rowsOf([
        wcell(2, 2, "b2"),
        wcell(2, 3, "b3", { type: "number", formula: "B2", cached: true }),
        wcell(3, 2, "c2"),
        wcell(3, 3, "c3")
      ])
    });
  };
  const onReference = (snapshot) => {
    references.push(snapshot);
  };
  const page = makePage({ rowCount: 3, columnCount: 3 });
  const { container, preview } = mount({ page, loadPage, onReference });

  clickCell(container, "B2");
  clickCell(container, "C3", { shiftKey: true });
  buttonOf(container, "insertReference").dispatch("click");
  await settle();

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request, {
    threadId: "thread-1",
    rootRevision: "root-1",
    path: "reports/book.xlsx",
    version: "v1",
    sheet: "Sheet1",
    rowStart: 2,
    columnStart: 2,
    rowCount: 2,
    columnCount: 2
  });
  assert.equal(references.length, 1);
  const snapshot = references[0];
  assert.deepEqual(snapshot.context, { threadId: "thread-1", rootRevision: "root-1", rootName: "fixture" });
  assert.equal(snapshot.path, "reports/book.xlsx");
  assert.equal(snapshot.version, "v1");
  assert.equal(snapshot.sheet, "Sheet1");
  assert.deepEqual(snapshot.range, { rowStart: 2, columnStart: 2, rowCount: 2, columnCount: 2 });
  assert.equal(snapshot.rows.length, 2);
  assert.deepEqual(snapshot.rows[0].cells[1], {
    ref: "C2", row: 2, column: 3, type: "number", value: "b3", cached: true, formula: "B2"
  });
  assert.equal(spies.counts.fetch, 0);
  assert.equal(spies.counts.webSocket, 0);
  assert.equal(spies.counts.storage, 0);
  assert.equal(spies.counts.sendBeacon, 0);
  assert.equal(statusOf(container).getAttribute("data-kind"), "success");
  assert.match(statusOf(container).textContent, /Reference added/);
});

test("onReference false or a throwing callback is reported and never claims success", async () => {
  const run = async (onReference) => {
    const loadPage = async (request) => pageFor(request, {
      rows: rowsOf([wcell(1, 1, "x")])
    });
    const { container } = mount({ page: makePage(), loadPage, onReference });
    clickCell(container, "A1");
    buttonOf(container, "insertReference").dispatch("click");
    await settle();
    return statusOf(container);
  };

  const rejected = await run(() => false);
  assert.equal(rejected.getAttribute("data-kind"), "error");
  assert.match(rejected.textContent, /not inserted/);
  assert.doesNotMatch(rejected.textContent, /Reference added/);

  const thrown = await run(() => {
    throw new Error("parent refused");
  });
  assert.equal(thrown.getAttribute("data-kind"), "error");
  assert.match(thrown.textContent, /not inserted/);

  const returnedError = await run(() => new Error("parent reported failure"));
  assert.equal(returnedError.getAttribute("data-kind"), "error");
  assert.match(returnedError.textContent, /not inserted/);
});

test("accepts only the exact page version, context and range after reload", async () => {
  const run = async (mutate) => {
    const references = [];
    const loadPage = async (request) => mutate(pageFor(request, {
      rows: rowsOf([wcell(1, 1, "x")])
    }));
    const { container } = mount({
      page: makePage(),
      loadPage,
      onReference: (snapshot) => references.push(snapshot)
    });
    clickCell(container, "A1");
    buttonOf(container, "insertReference").dispatch("click");
    await settle();
    return { references, status: statusOf(container), container };
  };

  const wrongVersion = await run((page) => ({ ...page, version: "v2" }));
  assert.equal(wrongVersion.references.length, 0);
  assert.match(wrongVersion.status.textContent, /changed/);

  const wrongContext = await run((page) => ({ ...page, context: { ...CONTEXT, threadId: "other" } }));
  assert.equal(wrongContext.references.length, 0);
  assert.match(wrongContext.status.textContent, /changed/);

  const wrongRootRevision = await run((page) => ({ ...page, context: { ...CONTEXT, rootRevision: "root-2" } }));
  assert.equal(wrongRootRevision.references.length, 0);

  const wrongRange = await run((page) => ({ ...page, rowStart: 2 }));
  assert.equal(wrongRange.references.length, 0);
  assert.match(wrongRange.status.textContent, /changed/);

  const wrongSheet = await run((page) => ({ ...page, sheet: "Other", sheets: [{ name: "Other", visibility: "visible" }] }));
  assert.equal(wrongSheet.references.length, 0);
});

test("rejects oversize selections and snapshots before invoking onReference", async () => {
  const references = [];
  const page = makePage({ rowCount: 200, columnCount: 50 });
  let loads = 0;
  const loadPage = async (request) => {
    loads += 1;
    return pageFor(request);
  };
  const { container } = mount({
    page,
    loadPage,
    onReference: (snapshot) => references.push(snapshot)
  });

  clickCell(container, "A1");
  clickCell(container, "AX200", { shiftKey: true });
  buttonOf(container, "insertReference").dispatch("click");
  await settle();
  assert.equal(loads, 0);
  assert.equal(references.length, 0);
  assert.match(statusOf(container).textContent, /too large/);

  // 2000 cells are within the cell ceiling but exceed the 64 KiB byte ceiling.
  const bytePage = makePage({
    rowCount: 40,
    columnCount: 50,
    rows: (() => {
      const rows = [];
      for (let row = 1; row <= 40; row += 1) {
        rows.push({
          index: row,
          cells: Array.from({ length: 50 }, (_, index) => (
            wcell(row, index + 1, "x".repeat(60))
          ))
        });
      }
      return rows;
    })()
  });
  const second = mount({
    page: bytePage,
    loadPage: async (request) => pageFor(request, { rows: bytePage.rows }),
    onReference: (snapshot) => references.push(snapshot)
  });
  clickCell(second.container, "A1");
  clickCell(second.container, "AX40", { shiftKey: true });
  buttonOf(second.container, "insertReference").dispatch("click");
  await settle();
  assert.equal(references.length, 0);
  assert.match(statusOf(second.container).textContent, /too large/);
});

test("cancels stale insertion when the selection changes and aborts loads on dispose", async () => {
  const pending = deferred();
  const calls = [];
  const references = [];
  const loadPage = (request, signal) => {
    calls.push({ request, signal });
    return pending.promise;
  };
  const page = makePage();
  const { container, preview } = mount({ page, loadPage, onReference: (snapshot) => references.push(snapshot) });

  clickCell(container, "A1");
  buttonOf(container, "insertReference").dispatch("click");
  await flush();
  assert.equal(calls.length, 1);
  clickCell(container, "B2");
  assert.equal(calls[0].signal.aborted, true);
  pending.resolve(pageFor(calls[0].request, { rows: [] }));
  await settle();
  assert.equal(references.length, 0);
  assert.equal(preview.getState().statusKind, "");

  const pendingLoad = deferred();
  const secondCalls = [];
  const second = mount({
    page: makePage({
      sheets: [
        { name: "Sheet1", visibility: "visible" },
        { name: "Hidden", visibility: "hidden" }
      ]
    }),
    loadPage: (request, signal) => {
      secondCalls.push({ request, signal });
      return pendingLoad.promise;
    }
  });
  const select = find(second.container, (candidate) => candidate.tagName === "SELECT");
  select.value = "Hidden";
  select.dispatch("change");
  assert.equal(secondCalls.length, 1);
  second.preview.dispose();
  assert.equal(secondCalls[0].signal.aborted, true);
  assert.equal(second.preview.getState().disposed, true);
  assert.equal(second.container.children.length, 0);
  pendingLoad.resolve(pageFor(secondCalls[0].request));
  await settle();
  assert.equal(second.container.children.length, 0);
});

test("external abort signal disposes listeners and never renders a late page", async () => {
  const controller = new AbortController();
  const pending = deferred();
  const { container, preview } = mount({
    page: makePage(),
    loadPage: () => pending.promise,
    signal: controller.signal
  });
  buttonOf(container, "nextRows").dispatch("click");
  assert.ok(gridOf(container));
  controller.abort();
  assert.equal(preview.getState().disposed, true);
  assert.equal(container.children.length, 0);
  pending.resolve(makePage({ rowStart: 3, hasMoreRows: true }));
  await settle();
  assert.equal(container.children.length, 0);
});

test("refreshLabels updates controls and hidden option text without rebuilding selection", () => {
  const labels = {};
  const t = (key) => labels[key];
  const page = makePage({
    sheets: [
      { name: "Visible", visibility: "visible" },
      { name: "Hidden", visibility: "hidden" }
    ],
    rowCount: 3,
    columnCount: 3
  });
  const { container, preview } = mount({ page, t });
  clickCell(container, "B2");
  const grid = gridOf(container);
  const activeCell = byAttr(grid, "data-ref", "B2");
  const selection = preview.getState().selection;

  labels["workbook.insertReference"] = "삽입";
  labels["workbook.grid"] = "격자";
  labels["workbook.sheet"] = "시트";
  labels["workbook.range"] = "범위";
  labels["workbook.sheetHidden"] = "{name} • 숨김";
  assert.equal(preview.refreshLabels(), true);

  assert.equal(gridOf(container), grid);
  assert.equal(byAttr(grid, "data-ref", "B2"), activeCell);
  assert.deepEqual(preview.getState().selection, selection);
  assert.equal(buttonOf(container, "insertReference").textContent, "삽입");
  assert.equal(gridOf(container).getAttribute("aria-label"), "격자");
  assert.equal(find(container, (candidate) => candidate.tagName === "SELECT").getAttribute("aria-label"), "시트");
  assert.equal(byAttr(container, "data-sheet-name", "Hidden").textContent, "Hidden • 숨김");
  assert.match(textOf(detailsOf(container)), /범위: B2/);
});

test("invalid or oversized pages fail closed with a visible status", () => {
  const traversal = mount({ page: makePage({ path: "../secret.xlsx" }) });
  assert.match(statusOf(traversal.container).textContent, /invalid or too large/);
  assert.equal(gridOf(traversal.container), undefined);

  const badVersion = mount({ page: makePage({ version: 7 }) });
  assert.match(statusOf(badVersion.container).textContent, /invalid or too large/);

  const tooManyRows = mount({ page: makePage({ rowCount: 201 }) });
  assert.match(statusOf(tooManyRows.container).textContent, /invalid or too large/);

  const hugeRows = [];
  for (let row = 1; row <= 200; row += 1) {
    hugeRows.push({
      index: row,
      cells: Array.from({ length: 50 }, (_, index) => wcell(row, index + 1, "x".repeat(60)))
    });
  }
  const oversized = mount({ page: makePage({ rowCount: 200, columnCount: 50, rows: hugeRows }) });
  assert.match(statusOf(oversized.container).textContent, /invalid or too large/);
});

function spyGlobals() {
  const counts = { fetch: 0, webSocket: 0, storage: 0, sendBeacon: 0 };
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  globalThis.fetch = () => {
    counts.fetch += 1;
    return Promise.reject(new Error("network blocked in test"));
  };
  globalThis.WebSocket = class FakeWebSocket {
    constructor() {
      counts.webSocket += 1;
    }
  };
  let storageDescriptor;
  try {
    storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem() {
          counts.storage += 1;
          return null;
        },
        setItem() {
          counts.storage += 1;
        },
        removeItem() {
          counts.storage += 1;
        }
      }
    });
  } catch {
    storageDescriptor = undefined;
  }
  return {
    counts,
    restore() {
      if (originalFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = originalFetch;
      if (originalWebSocket === undefined) delete globalThis.WebSocket;
      else globalThis.WebSocket = originalWebSocket;
      if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
      else delete globalThis.localStorage;
    }
  };
}
