// Read-only XLSX preview.
//
// Responsibilities:
//   * render one already-authorized workbook page with textContent only,
//   * page sheets, rows and columns through an injected `loadPage`,
//   * track a cell/range selection with mouse and keyboard,
//   * reload the exact selected range on demand and hand a bounded snapshot to
//     the parent via `onReference` (never send a message itself).
//
// This module never performs network/RPC, drafts, storage, auth or workbook
// writes. The only asynchronous input is the injected `loadPage(request,
// signal)` function. Every rendered workbook string is untrusted display data.

import {
  buildWorkbookReference,
  workbookColumnName,
  workbookSelectionRange,
  MAX_REFERENCE_CELLS,
  MAX_ROW_INDEX,
  MAX_COLUMN_INDEX
} from "./workbook-reference.js";
import { workbookMessages } from "./workbook-messages.js";

export const WORKBOOK_PAGE_MAX_BYTES = 512 * 1024;
export const WORKBOOK_PREVIEW_MAX_ROWS = 200;
export const WORKBOOK_PREVIEW_MAX_COLUMNS = 50;

const MAX_SHEETS = 100;
const MAX_WARNINGS = 20;
const MAX_PAGE_TEXT_CHARS = 32768;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const ENGLISH = workbookMessages.en;
let previewSequence = 0;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidPage(message) {
  return codedError("WORKBOOK_PREVIEW_INVALID", message);
}

function limitedPage(message) {
  return codedError("WORKBOOK_PREVIEW_LIMIT", message);
}

function changedPage(message) {
  return codedError("WORKBOOK_PREVIEW_CHANGED", message);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function utf8Length(text) {
  let bytes = 0;
  for (const character of String(text)) {
    const codePoint = character.codePointAt(0);
    if (codePoint < 0x80) bytes += 1;
    else if (codePoint < 0x800) bytes += 2;
    else if (codePoint < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function formatLabel(template, params) {
  return String(template).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ""));
}

function createLabeler(t) {
  return (key, params) => {
    const fullKey = `workbook.${key}`;
    let value = null;
    if (typeof t === "function") {
      try {
        value = t(fullKey, params);
      } catch {
        value = null;
      }
    }
    if (typeof value !== "string" || value.length === 0 || value === fullKey) {
      value = ENGLISH[fullKey] ?? key;
    }
    return formatLabel(value, params);
  };
}

function safeText(value, maximum = MAX_PAGE_TEXT_CHARS) {
  return typeof value === "string" && value.length <= maximum && !CONTROL_CHARS.test(value);
}

function safeRelativePath(value) {
  if (!safeText(value, 500)) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (value.includes("://")) return false;
  const segments = value.split(/[\\/]/);
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return false;
    if (segment.includes(":")) return false;
  }
  return /\.xlsx$/i.test(segments[segments.length - 1]);
}

function normalizeContext(value) {
  if (!isPlainObject(value)) throw invalidPage("Workbook context is invalid.");
  if (!safeText(value.threadId, 200) || value.threadId.trim() !== value.threadId) {
    throw invalidPage("Workbook thread id is invalid.");
  }
  if (!safeText(value.rootRevision, 200) || value.rootRevision.trim() !== value.rootRevision) {
    throw invalidPage("Workbook root revision is invalid.");
  }
  const context = { threadId: value.threadId, rootRevision: value.rootRevision };
  if (typeof value.rootName === "string" && value.rootName.trim() === value.rootName
    && value.rootName.length > 0 && value.rootName.length <= 200
    && !CONTROL_CHARS.test(value.rootName)
    && !/[/\\]/.test(value.rootName)
    && value.rootName !== "." && value.rootName !== ".."
    && !/^[A-Za-z]:/.test(value.rootName)) {
    context.rootName = value.rootName;
  }
  return context;
}

function normalizeSheets(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SHEETS) {
    throw invalidPage("Workbook sheets are invalid.");
  }
  return value.map((sheet) => {
    if (!isPlainObject(sheet) || !safeText(sheet.name, 1024) || sheet.name.length === 0) {
      throw invalidPage("Workbook sheet entry is invalid.");
    }
    const visibility = sheet.visibility === "hidden" || sheet.visibility === "veryHidden"
      ? sheet.visibility
      : "visible";
    return { name: sheet.name, visibility };
  });
}

function normalizeRows(value, rowStart, columnStart, rowCount, columnCount) {
  if (!Array.isArray(value) || value.length > WORKBOOK_PREVIEW_MAX_ROWS) {
    throw invalidPage("Workbook rows are invalid.");
  }
  const rowEnd = rowStart + rowCount - 1;
  const columnEnd = columnStart + columnCount - 1;
  return value.map((row) => {
    if (!isPlainObject(row) || !Number.isInteger(row.index) || row.index < rowStart || row.index > rowEnd) {
      throw invalidPage("Workbook row is outside the current page.");
    }
    if (!Array.isArray(row.cells) || row.cells.length > columnCount) {
      throw invalidPage("Workbook row cells are invalid.");
    }
    const cells = row.cells.map((cell) => {
      if (!isPlainObject(cell)) throw invalidPage("Workbook cell is invalid.");
      if (!Number.isInteger(cell.row) || cell.row !== row.index) {
        throw invalidPage("Workbook cell row is inconsistent.");
      }
      if (!Number.isInteger(cell.column) || cell.column < columnStart || cell.column > columnEnd) {
        throw invalidPage("Workbook cell column is outside the current page.");
      }
      const expectedRef = `${workbookColumnName(cell.column)}${cell.row}`;
      if (typeof cell.ref !== "string" || cell.ref !== expectedRef) {
        throw invalidPage("Workbook cell reference is inconsistent.");
      }
      if (typeof cell.type !== "string" || cell.type.length === 0 || cell.type.length > 64) {
        throw invalidPage("Workbook cell type is invalid.");
      }
      const output = {
        ref: expectedRef,
        row: cell.row,
        column: cell.column,
        type: cell.type,
        value: normalizeCellValue(cell.value),
        cached: false
      };
      if (cell.formula !== undefined && cell.formula !== null) {
        if (typeof cell.formula !== "string" || cell.formula.length > MAX_PAGE_TEXT_CHARS) {
          throw invalidPage("Workbook cell formula is invalid.");
        }
        output.formula = cell.formula;
      }
      if (typeof cell.cached === "boolean") output.cached = cell.cached;
      return output;
    });
    return { index: row.index, cells };
  });
}

function normalizeCellValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    if (value.length > MAX_PAGE_TEXT_CHARS) throw invalidPage("Workbook cell text is too large.");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidPage("Workbook numeric cell is invalid.");
    return value;
  }
  if (typeof value === "boolean") return value;
  throw invalidPage("Workbook cell value is invalid.");
}

function normalizePage(input) {
  if (!isPlainObject(input)) throw invalidPage("Workbook page is invalid.");
  let serialized;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw invalidPage("Workbook page is not serializable.");
  }
  if (typeof serialized !== "string" || utf8Length(serialized) > WORKBOOK_PAGE_MAX_BYTES) {
    throw limitedPage("Workbook page exceeds the preview byte limit.");
  }
  if (input.kind !== "workbook") throw invalidPage("Workbook kind is invalid.");
  const context = normalizeContext(input.context);
  if (typeof input.path !== "string" || !safeRelativePath(input.path)) {
    throw invalidPage("Workbook path is invalid.");
  }
  if (typeof input.version !== "string" || input.version.length === 0 || input.version.length > 200
    || CONTROL_CHARS.test(input.version) || input.version.trim().length === 0) {
    throw invalidPage("Workbook version is invalid.");
  }
  const sheets = normalizeSheets(input.sheets);
  if (typeof input.sheet !== "string" || !sheets.some((sheet) => sheet.name === input.sheet)) {
    throw invalidPage("Workbook selected sheet is invalid.");
  }
  const rowStart = input.rowStart;
  const columnStart = input.columnStart;
  const rowCount = input.rowCount;
  const columnCount = input.columnCount;
  if (!Number.isInteger(rowStart) || rowStart < 1 || rowStart > MAX_ROW_INDEX) {
    throw invalidPage("Workbook rowStart is invalid.");
  }
  if (!Number.isInteger(columnStart) || columnStart < 1 || columnStart > MAX_COLUMN_INDEX) {
    throw invalidPage("Workbook columnStart is invalid.");
  }
  if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > WORKBOOK_PREVIEW_MAX_ROWS) {
    throw invalidPage("Workbook rowCount is invalid.");
  }
  if (!Number.isInteger(columnCount) || columnCount < 1 || columnCount > WORKBOOK_PREVIEW_MAX_COLUMNS) {
    throw invalidPage("Workbook columnCount is invalid.");
  }
  if (rowStart + rowCount - 1 > MAX_ROW_INDEX) throw invalidPage("Workbook rows are out of bounds.");
  if (columnStart + columnCount - 1 > MAX_COLUMN_INDEX) throw invalidPage("Workbook columns are out of bounds.");
  const warnings = Array.isArray(input.warnings)
    ? input.warnings.slice(0, MAX_WARNINGS).filter((warning) => safeText(warning, 500))
    : [];
  const size = input.size;
  return {
    kind: "workbook",
    context,
    path: input.path,
    name: typeof input.name === "string" && input.name.length <= 500 && !CONTROL_CHARS.test(input.name)
      ? input.name
      : input.path.split(/[\\/]/).pop(),
    size: Number.isSafeInteger(size) && size >= 0 ? size : undefined,
    version: input.version,
    sheets,
    sheet: input.sheet,
    rows: normalizeRows(input.rows, rowStart, columnStart, rowCount, columnCount),
    rowStart,
    columnStart,
    rowCount,
    columnCount,
    hasMoreRows: input.hasMoreRows === true,
    hasMoreColumns: input.hasMoreColumns === true,
    warnings
  };
}

function cellKey(row, column) {
  return `${row}:${column}`;
}

function a1(row, column) {
  return `${workbookColumnName(column)}${row}`;
}

function rangeA1(range) {
  const start = a1(range.rowStart, range.columnStart);
  const end = a1(range.rowStart + range.rowCount - 1, range.columnStart + range.columnCount - 1);
  return start === end ? start : `${start}:${end}`;
}

function displayValue(value) {
  if (value === undefined || value === null) return "";
  return String(value);
}

function looksLikeLargeNumber(value) {
  const text = String(value ?? "");
  const digits = text.replace(/[^0-9]/g, "").replace(/^0+/, "");
  return digits.length > 15;
}

function sameRange(first, second) {
  return Boolean(first && second)
    && first.rowStart === second.rowStart
    && first.columnStart === second.columnStart
    && first.rowCount === second.rowCount
    && first.columnCount === second.columnCount;
}

export function createWorkbookPreview({
  container,
  document: doc = container?.ownerDocument,
  t,
  loadPage,
  onReference,
  signal
} = {}) {
  if (!container || typeof container.replaceChildren !== "function") {
    throw new TypeError("createWorkbookPreview requires a container element.");
  }
  if (!doc || typeof doc.createElement !== "function") {
    throw new TypeError("createWorkbookPreview requires a document.");
  }
  if (typeof loadPage !== "function") {
    throw new TypeError("createWorkbookPreview requires loadPage(request, signal).");
  }

  const label = createLabeler(t);
  const instanceId = `workbook-preview-${++previewSequence}`;
  const listeners = [];
  let ui = null;
  let disposed = false;
  let identity = null;
  let view = null;
  let pageState = null;
  let cellIndex = new Map();
  let selection = null;
  let statusText = "";
  let statusKind = "";
  let loading = false;
  let inserting = false;
  let pageAbort = null;
  let insertAbort = null;
  let pageGeneration = 0;
  let insertGeneration = 0;
  let externalAbortHandler = null;

  const listen = (element, type, handler) => {
    if (!element || typeof element.addEventListener !== "function") return;
    element.addEventListener(type, handler);
    listeners.push([element, type, handler]);
  };
  const removeListeners = () => {
    for (const [element, type, handler] of listeners.splice(0)) {
      element.removeEventListener(type, handler);
    }
  };
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const button = (key) => {
    const element = node("button");
    element.type = "button";
    element.setAttribute("data-label-key", key);
    return element;
  };

  function abortPage() {
    if (!pageAbort) return;
    const controller = pageAbort;
    pageAbort = null;
    controller.abort();
  }

  function abortInsert() {
    if (!insertAbort) return;
    const controller = insertAbort;
    insertAbort = null;
    controller.abort();
  }

  function invalidatePage() {
    pageGeneration += 1;
    abortPage();
  }

  function invalidateInsert() {
    insertGeneration += 1;
    abortInsert();
    inserting = false;
    syncControls();
  }

  function setStatus(text, kind = "") {
    statusText = typeof text === "string" ? text : "";
    statusKind = typeof kind === "string" ? kind : "";
    if (ui?.status) {
      ui.status.textContent = statusText;
      if (statusKind) ui.status.setAttribute("data-kind", statusKind);
      else ui.status.removeAttribute("data-kind");
    }
  }

  function syncControls() {
    if (!ui || disposed || !view) return;
    const busy = loading || inserting;
    ui.sheetSelect.disabled = busy;
    ui.prevRows.disabled = busy || view.rowStart <= 1;
    ui.nextRows.disabled = busy || !pageState?.hasMoreRows;
    ui.prevColumns.disabled = busy || view.columnStart <= 1;
    ui.nextColumns.disabled = busy || !pageState?.hasMoreColumns;
    ui.startRow.disabled = busy;
    ui.startColumn.disabled = busy;
    ui.jump.disabled = busy;
    ui.insert.disabled = busy || !selection;
    ui.insert.textContent = inserting ? label("inserting") : label("insertReference");
    ui.grid.setAttribute("aria-busy", busy ? "true" : "false");
  }

  function currentRange() {
    if (!selection) return null;
    return workbookSelectionRange(selection.anchor, selection.active);
  }

  function clampCell(cell) {
    if (!view) return cell;
    const rowMin = view.rowStart;
    const rowMax = view.rowStart + view.rowCount - 1;
    const columnMin = view.columnStart;
    const columnMax = view.columnStart + view.columnCount - 1;
    return {
      row: Math.min(rowMax, Math.max(rowMin, cell.row)),
      column: Math.min(columnMax, Math.max(columnMin, cell.column))
    };
  }

  function renderDetails() {
    if (!ui) return;
    const output = [];
    const range = currentRange();
    if (!range || !selection) {
      output.push(node("p", label("noSelection")));
    } else {
      output.push(node("p", `${label("range")}: ${rangeA1(range)}`));
      const active = selection.active;
      output.push(node("p", `${label("cell")}: ${a1(active.row, active.column)}`));
      const cell = cellIndex.get(cellKey(active.row, active.column));
      if (!cell) {
        output.push(node("p", label("emptyCell")));
      } else {
        output.push(node("p", `${label("cellType")}: ${cell.type}`));
        output.push(node("p", `${label("cellValue")}: ${displayValue(cell.value)}`));
        if (cell.formula !== undefined) {
          output.push(node("p", `${label("formula")}: ${cell.formula}`));
          output.push(node("p", cell.cached
            ? `${label("formulaCached")}: ${displayValue(cell.value)}`
            : label("formulaNotCached")));
        }
        if (cell.type === "date") output.push(node("p", label("dateRawNote")));
        if (cell.type === "number" && looksLikeLargeNumber(cell.value)) {
          output.push(node("p", label("largeNumberNote")));
        }
      }
    }
    if (pageState?.warnings?.length) {
      output.push(node("p", `${label("warnings")}: ${pageState.warnings.join(" | ")}`));
    }
    ui.details.replaceChildren(...output);
  }

  function renderSelection() {
    if (!ui) return;
    const range = currentRange();
    for (const entry of ui.cells) {
      const selected = Boolean(range)
        && entry.row >= range.rowStart && entry.row < range.rowStart + range.rowCount
        && entry.column >= range.columnStart && entry.column < range.columnStart + range.columnCount;
      entry.element.setAttribute("aria-selected", selected ? "true" : "false");
    }
    if (selection) {
      ui.grid.setAttribute("aria-activedescendant", `${instanceId}-cell-${selection.active.row}-${selection.active.column}`);
    } else {
      ui.grid.removeAttribute("aria-activedescendant");
    }
    renderDetails();
    syncControls();
  }

  function setSelection(active, anchor) {
    if (disposed || !view) return;
    const wasInserting = inserting;
    const nextActive = clampCell(active);
    const nextAnchor = clampCell(anchor ?? nextActive);
    selection = { active: nextActive, anchor: nextAnchor };
    invalidateInsert();
    if (wasInserting) setStatus("");
    renderSelection();
  }

  function sheetLabel(name, visibility) {
    return visibility === "visible" ? name : label("sheetHidden", { name });
  }

  function applyLabels() {
    if (!ui) return;
    for (const target of ui.labelTargets) {
      if (target.attribute === "aria-label") {
        target.element.setAttribute("aria-label", label(target.key));
      } else {
        target.element.textContent = label(target.key);
      }
    }
    if (ui.sheetSelect && ui.sheetOptions) {
      for (const option of ui.sheetOptions) {
        const name = option.getAttribute("data-sheet-name") ?? "";
        const visibility = option.getAttribute("data-sheet-visibility") ?? "visible";
        option.textContent = sheetLabel(name, visibility);
      }
    }
    if (ui.moreRows) {
      ui.moreRows.textContent = pageState?.hasMoreRows ? label("moreRows") : "";
    }
    if (ui.moreColumns) {
      ui.moreColumns.textContent = pageState?.hasMoreColumns ? label("moreColumns") : "";
    }
    syncControls();
  }

  function renderPage(page) {
    pageState = page;
    view = {
      sheet: page.sheet,
      rowStart: page.rowStart,
      columnStart: page.columnStart,
      rowCount: page.rowCount,
      columnCount: page.columnCount
    };
    cellIndex = new Map();
    for (const row of page.rows) {
      for (const cell of row.cells) cellIndex.set(cellKey(cell.row, cell.column), cell);
    }
    removeListeners();

    const labelTargets = [];
    const toolbar = node("div");
    toolbar.className = "workbook-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", label("title"));

    const sheetSelect = node("select");
    sheetSelect.setAttribute("aria-label", label("sheet"));
    labelTargets.push({ element: sheetSelect, key: "sheet", attribute: "aria-label" });
    const sheetOptions = [];
    for (const sheet of page.sheets) {
      const option = node("option", sheetLabel(sheet.name, sheet.visibility));
      option.value = sheet.name;
      option.setAttribute("data-sheet-name", sheet.name);
      option.setAttribute("data-sheet-visibility", sheet.visibility);
      if (sheet.name === page.sheet) option.selected = true;
      sheetSelect.append(option);
      sheetOptions.push(option);
    }
    sheetSelect.value = page.sheet;

    const prevRows = button("previousRows");
    const nextRows = button("nextRows");
    const prevColumns = button("previousColumns");
    const nextColumns = button("nextColumns");
    const startRow = node("input");
    startRow.type = "number";
    startRow.min = "1";
    startRow.max = String(MAX_ROW_INDEX);
    startRow.value = String(page.rowStart);
    startRow.setAttribute("aria-label", label("startRow"));
    labelTargets.push({ element: startRow, key: "startRow", attribute: "aria-label" });
    const startColumn = node("input");
    startColumn.type = "number";
    startColumn.min = "1";
    startColumn.max = String(MAX_COLUMN_INDEX);
    startColumn.value = String(page.columnStart);
    startColumn.setAttribute("aria-label", label("startColumn"));
    labelTargets.push({ element: startColumn, key: "startColumn", attribute: "aria-label" });
    const jump = button("jump");
    const insert = button("insertReference");
    for (const target of [prevRows, nextRows, prevColumns, nextColumns, jump, insert]) {
      labelTargets.push({ element: target, key: target.getAttribute("data-label-key"), attribute: null });
    }

    toolbar.append(sheetSelect, prevRows, nextRows, startRow, startColumn, jump, prevColumns, nextColumns, insert);

    const status = node("p");
    status.className = "workbook-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-label", label("status"));
    status.textContent = statusText;

    const moreRows = node("p");
    moreRows.className = "workbook-more";
    moreRows.textContent = page.hasMoreRows ? label("moreRows") : "";
    const moreColumns = node("p");
    moreColumns.className = "workbook-more";
    moreColumns.textContent = page.hasMoreColumns ? label("moreColumns") : "";

    const details = node("div");
    details.className = "workbook-details";

    const table = node("table");
    table.setAttribute("role", "grid");
    table.setAttribute("tabindex", "0");
    table.setAttribute("aria-label", label("grid"));
    table.setAttribute("aria-rowcount", String(page.rowCount));
    table.setAttribute("aria-colcount", String(page.columnCount));
    table.setAttribute("aria-multiselectable", "true");
    labelTargets.push({ element: table, key: "grid", attribute: "aria-label" });

    const thead = node("thead");
    const headRow = node("tr");
    headRow.append(node("th", ""));
    for (let offset = 0; offset < page.columnCount; offset += 1) {
      const column = page.columnStart + offset;
      const header = node("th", workbookColumnName(column));
      header.setAttribute("scope", "col");
      header.setAttribute("aria-colindex", String(offset + 1));
      headRow.append(header);
    }
    thead.append(headRow);

    const tbody = node("tbody");
    const renderedCells = [];
    for (let rowOffset = 0; rowOffset < page.rowCount; rowOffset += 1) {
      const rowIndex = page.rowStart + rowOffset;
      const tr = node("tr");
      const rowHeader = node("th", String(rowIndex));
      rowHeader.setAttribute("scope", "row");
      rowHeader.setAttribute("aria-rowindex", String(rowOffset + 1));
      tr.append(rowHeader);
      for (let columnOffset = 0; columnOffset < page.columnCount; columnOffset += 1) {
        const columnIndex = page.columnStart + columnOffset;
        const ref = a1(rowIndex, columnIndex);
        const cell = cellIndex.get(cellKey(rowIndex, columnIndex));
        const td = node("td", cell ? displayValue(cell.value) : "");
        td.setAttribute("role", "gridcell");
        td.setAttribute("id", `${instanceId}-cell-${rowIndex}-${columnIndex}`);
        td.setAttribute("data-row", String(rowIndex));
        td.setAttribute("data-column", String(columnIndex));
        td.setAttribute("data-ref", ref);
        td.setAttribute("aria-selected", "false");
        td.setAttribute("aria-rowindex", String(rowOffset + 1));
        td.setAttribute("aria-colindex", String(columnOffset + 1));
        tr.append(td);
        renderedCells.push({ element: td, row: rowIndex, column: columnIndex });
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);

    const surface = node("div");
    surface.className = "workbook-surface";
    surface.append(table);

    ui = {
      toolbar,
      sheetSelect,
      sheetOptions,
      prevRows,
      nextRows,
      prevColumns,
      nextColumns,
      startRow,
      startColumn,
      jump,
      insert,
      status,
      moreRows,
      moreColumns,
      details,
      surface,
      grid: table,
      cells: renderedCells,
      labelTargets
    };
    container.replaceChildren(toolbar, status, moreRows, moreColumns, surface, details);
    applyLabels();
    if (statusText) status.textContent = statusText;

    const navigate = (target) => {
      if (disposed || !identity) return;
      const maxRowStart = MAX_ROW_INDEX - view.rowCount + 1;
      const maxColumnStart = MAX_COLUMN_INDEX - view.columnCount + 1;
      const nextRowStart = target.rowStart ?? view.rowStart;
      const nextColumnStart = target.columnStart ?? view.columnStart;
      if (nextRowStart < 1 || nextRowStart > maxRowStart) return;
      if (nextColumnStart < 1 || nextColumnStart > maxColumnStart) return;
      void loadView({
        sheet: target.sheet ?? view.sheet,
        rowStart: nextRowStart,
        columnStart: nextColumnStart,
        rowCount: view.rowCount,
        columnCount: view.columnCount
      });
    };

    const nextRowStart = () => Math.min(view.rowStart + view.rowCount, MAX_ROW_INDEX - view.rowCount + 1);
    const nextColumnStart = () => Math.min(view.columnStart + view.columnCount, MAX_COLUMN_INDEX - view.columnCount + 1);
    listen(prevRows, "click", () => navigate({ rowStart: Math.max(1, view.rowStart - view.rowCount) }));
    listen(nextRows, "click", () => navigate({ rowStart: nextRowStart() }));
    listen(prevColumns, "click", () => navigate({ columnStart: Math.max(1, view.columnStart - view.columnCount) }));
    listen(nextColumns, "click", () => navigate({ columnStart: nextColumnStart() }));
    listen(jump, "click", submitJump);
    listen(startRow, "change", submitJump);
    listen(startColumn, "change", submitJump);
    const enterJump = (event) => {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault?.();
      submitJump();
    };
    listen(startRow, "keydown", enterJump);
    listen(startColumn, "keydown", enterJump);
    listen(sheetSelect, "change", () => {
      if (disposed || !view) return;
      const name = sheetSelect.value;
      if (typeof name !== "string" || name.length === 0) return;
      void loadView({ sheet: name, rowStart: 1, columnStart: 1, rowCount: view.rowCount, columnCount: view.columnCount });
    });
    listen(insert, "click", (event) => {
      event?.preventDefault?.();
      void insertReference();
    });
    listen(table, "click", (event) => {
      const target = event?.target;
      if (!target || typeof target.getAttribute !== "function") return;
      const row = Number(target.getAttribute("data-row"));
      const column = Number(target.getAttribute("data-column"));
      if (!Number.isInteger(row) || !Number.isInteger(column)) return;
      const active = { row, column };
      setSelection(active, event.shiftKey && selection ? selection.anchor : active);
      if (typeof table.focus === "function") table.focus();
    });
    listen(table, "keydown", (event) => {
      if (disposed || !view) return;
      let rowDelta = 0;
      let columnDelta = 0;
      if (event.key === "ArrowUp") rowDelta = -1;
      else if (event.key === "ArrowDown") rowDelta = 1;
      else if (event.key === "ArrowLeft") columnDelta = -1;
      else if (event.key === "ArrowRight") columnDelta = 1;
      else return;
      event.preventDefault?.();
      const base = selection
        ? selection.active
        : { row: view.rowStart, column: view.columnStart };
      const active = clampCell({ row: base.row + rowDelta, column: base.column + columnDelta });
      const anchor = event.shiftKey && selection ? selection.anchor : active;
      setSelection(active, anchor);
    });

    renderSelection();
  }

  function submitJump() {
    if (disposed || !ui || !view || loading || inserting) return;
    const row = Number(ui.startRow.value);
    const column = Number(ui.startColumn.value);
    const maxRowStart = MAX_ROW_INDEX - view.rowCount + 1;
    const maxColumnStart = MAX_COLUMN_INDEX - view.columnCount + 1;
    let valid = true;
    if (!Number.isInteger(row) || row < 1 || row > maxRowStart) {
      ui.startRow.setAttribute("aria-invalid", "true");
      valid = false;
    } else {
      ui.startRow.removeAttribute("aria-invalid");
    }
    if (!Number.isInteger(column) || column < 1 || column > maxColumnStart) {
      ui.startColumn.setAttribute("aria-invalid", "true");
      valid = false;
    } else {
      ui.startColumn.removeAttribute("aria-invalid");
    }
    if (!valid) {
      setStatus(label("invalidStart"), "error");
      return;
    }
    if (row === view.rowStart && column === view.columnStart) return;
    void loadView({ rowStart: row, columnStart: column });
  }

  function requestFor(target) {
    return {
      threadId: identity.context.threadId,
      rootRevision: identity.context.rootRevision,
      path: identity.path,
      version: identity.version,
      sheet: target.sheet,
      rowStart: target.rowStart,
      columnStart: target.columnStart,
      rowCount: target.rowCount,
      columnCount: target.columnCount
    };
  }

  function identityMatches(page) {
    return page.path === identity.path
      && page.version === identity.version
      && page.context.threadId === identity.context.threadId
      && page.context.rootRevision === identity.context.rootRevision;
  }

  async function loadView(target) {
    if (disposed || !identity || !view) return false;
    const request = {
      ...requestFor({
        sheet: target.sheet ?? view.sheet,
        rowStart: target.rowStart ?? view.rowStart,
        columnStart: target.columnStart ?? view.columnStart,
        rowCount: target.rowCount ?? view.rowCount,
        columnCount: target.columnCount ?? view.columnCount
      })
    };
    if (!sameSheetOrRange(request)) return false;
    invalidatePage();
    const controller = new AbortController();
    pageAbort = controller;
    const own = pageGeneration;
    invalidateInsert();
    selection = null;
    renderSelection();
    loading = true;
    setStatus(label("loading"));
    syncControls();
    try {
      const result = await loadPage(request, controller.signal);
      if (disposed || own !== pageGeneration || controller.signal.aborted) return false;
      const page = normalizePage(result);
      if (!identityMatches(page)) throw changedPage("Workbook identity changed.");
      if (page.sheet !== request.sheet
        || page.rowStart !== request.rowStart
        || page.columnStart !== request.columnStart
        || page.rowCount !== request.rowCount
        || page.columnCount !== request.columnCount) {
        throw changedPage("Workbook page does not match the request.");
      }
      renderPage(page);
      setStatus("");
      return true;
    } catch (error) {
      if (disposed || own !== pageGeneration || controller.signal.aborted || error?.name === "AbortError") {
        return false;
      }
      setStatus(error?.code === "WORKBOOK_PREVIEW_CHANGED" ? label("changed") : label("loadFailed"), "error");
      return false;
    } finally {
      if (pageAbort === controller) pageAbort = null;
      if (!disposed && own === pageGeneration) {
        loading = false;
        syncControls();
      }
    }
  }

  function sameSheetOrRange(request) {
    return typeof request.sheet === "string"
      && request.sheet.length > 0
      && Number.isInteger(request.rowStart) && request.rowStart >= 1 && request.rowStart <= MAX_ROW_INDEX
      && Number.isInteger(request.columnStart) && request.columnStart >= 1 && request.columnStart <= MAX_COLUMN_INDEX
      && Number.isInteger(request.rowCount) && request.rowCount >= 1 && request.rowCount <= WORKBOOK_PREVIEW_MAX_ROWS
      && Number.isInteger(request.columnCount) && request.columnCount >= 1 && request.columnCount <= WORKBOOK_PREVIEW_MAX_COLUMNS;
  }

  function snapshotRows(page, range) {
    const rowEnd = range.rowStart + range.rowCount - 1;
    const columnEnd = range.columnStart + range.columnCount - 1;
    const rows = [];
    let count = 0;
    for (const row of page.rows) {
      if (row.index < range.rowStart || row.index > rowEnd) continue;
      const cells = [];
      for (const cell of row.cells) {
        if (cell.row < range.rowStart || cell.row > rowEnd
          || cell.column < range.columnStart || cell.column > columnEnd) {
          throw changedPage("Workbook cell is outside the selected range.");
        }
        count += 1;
        if (count > MAX_REFERENCE_CELLS) {
          throw codedError("WORKBOOK_REFERENCE_LIMIT", "Workbook selection exceeds the reference cell limit.");
        }
        const output = {
          ref: cell.ref,
          row: cell.row,
          column: cell.column,
          type: cell.type,
          value: cell.value,
          cached: cell.cached === true
        };
        if (cell.formula !== undefined) output.formula = cell.formula;
        cells.push(output);
      }
      if (cells.length > 0) rows.push({ index: row.index, cells });
    }
    return rows;
  }

  async function insertReference() {
    if (disposed || !identity || !view || !selection || loading || inserting) return false;
    if (typeof onReference !== "function") {
      setStatus(label("referenceUnavailable"), "error");
      return false;
    }
    const range = currentRange();
    if (!range) return false;
    if (range.rowCount * range.columnCount > MAX_REFERENCE_CELLS) {
      setStatus(label("selectionTooLarge"), "error");
      return false;
    }
    const request = requestFor({
      sheet: view.sheet,
      rowStart: range.rowStart,
      columnStart: range.columnStart,
      rowCount: range.rowCount,
      columnCount: range.columnCount
    });
    invalidateInsert();
    const controller = new AbortController();
    insertAbort = controller;
    const own = insertGeneration;
    inserting = true;
    setStatus(label("inserting"));
    syncControls();
    try {
      const result = await loadPage(request, controller.signal);
      if (disposed || own !== insertGeneration || controller.signal.aborted) return false;
      const page = normalizePage(result);
      if (!identityMatches(page)) throw changedPage("Workbook identity changed.");
      if (page.sheet !== view.sheet
        || page.rowStart !== request.rowStart
        || page.columnStart !== request.columnStart
        || page.rowCount !== request.rowCount
        || page.columnCount !== request.columnCount) {
        throw changedPage("Workbook page does not match the selected range.");
      }
      if (!sameRange(currentRange(), range)) throw changedPage("Workbook selection changed.");
      const snapshot = {
        context: { ...identity.context },
        path: identity.path,
        version: identity.version,
        sheet: view.sheet,
        range: {
          rowStart: range.rowStart,
          columnStart: range.columnStart,
          rowCount: range.rowCount,
          columnCount: range.columnCount
        },
        rows: snapshotRows(page, range)
      };
      // Validate and bound the snapshot before exposing it to the parent.
      buildWorkbookReference(snapshot);
      if (disposed || own !== insertGeneration || controller.signal.aborted) return false;
      const outcome = await onReference(snapshot);
      if (disposed || own !== insertGeneration) return false;
      if (outcome === false || outcome instanceof Error) {
        setStatus(label("insertFailed"), "error");
        return false;
      }
      setStatus(label("inserted"), "success");
      return true;
    } catch (error) {
      if (disposed || own !== insertGeneration || controller.signal.aborted || error?.name === "AbortError") {
        return false;
      }
      if (error?.code === "WORKBOOK_REFERENCE_LIMIT" || error?.code === "WORKBOOK_PREVIEW_LIMIT") {
        setStatus(label("selectionTooLarge"), "error");
      } else if (error?.code === "WORKBOOK_PREVIEW_CHANGED"
        || error?.code === "WORKBOOK_PREVIEW_INVALID"
        || error?.code === "WORKBOOK_REFERENCE_INVALID") {
        setStatus(label("changed"), "error");
      } else {
        setStatus(label("insertFailed"), "error");
      }
      return false;
    } finally {
      if (insertAbort === controller) insertAbort = null;
      if (!disposed && own === insertGeneration) {
        inserting = false;
        syncControls();
      }
    }
  }

  function show(page) {
    if (disposed) return false;
    let normalized;
    try {
      normalized = normalizePage(page);
    } catch {
      invalidatePage();
      invalidateInsert();
      removeListeners();
      identity = null;
      view = null;
      pageState = null;
      cellIndex = new Map();
      selection = null;
      ui = null;
      const failure = node("p");
      failure.className = "workbook-status";
      failure.setAttribute("role", "status");
      failure.setAttribute("aria-live", "polite");
      failure.textContent = label("invalidPage");
      container.replaceChildren(failure);
      setStatus(label("invalidPage"), "error");
      return false;
    }
    invalidatePage();
    invalidateInsert();
    identity = {
      context: { ...normalized.context },
      path: normalized.path,
      name: normalized.name,
      size: normalized.size,
      version: normalized.version
    };
    selection = null;
    loading = false;
    inserting = false;
    renderPage(normalized);
    setStatus("");
    return true;
  }

  function refreshLabels() {
    if (disposed || !ui) return false;
    applyLabels();
    if (ui.status) ui.status.setAttribute("aria-label", label("status"));
    renderDetails();
    return true;
  }

  function getState() {
    const range = currentRange();
    return {
      disposed,
      loading,
      inserting,
      busy: loading || inserting,
      sheet: view?.sheet ?? null,
      path: identity?.path ?? null,
      version: identity?.version ?? null,
      page: pageState
        ? {
            rowStart: pageState.rowStart,
            columnStart: pageState.columnStart,
            rowCount: pageState.rowCount,
            columnCount: pageState.columnCount,
            hasMoreRows: pageState.hasMoreRows,
            hasMoreColumns: pageState.hasMoreColumns
          }
        : null,
      selection: selection
        ? { active: { ...selection.active }, anchor: { ...selection.anchor } }
        : null,
      activeCell: selection ? { ...selection.active } : null,
      range: range ? { ...range } : null,
      a1: range ? rangeA1(range) : null,
      warnings: pageState ? [...pageState.warnings] : [],
      status: statusText,
      statusKind
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    pageGeneration += 1;
    insertGeneration += 1;
    abortPage();
    abortInsert();
    loading = false;
    inserting = false;
    if (externalAbortHandler && signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", externalAbortHandler);
    }
    externalAbortHandler = null;
    removeListeners();
    ui = null;
    identity = null;
    view = null;
    pageState = null;
    cellIndex = new Map();
    selection = null;
    statusText = "";
    statusKind = "";
    container.replaceChildren();
  }

  if (signal && typeof signal.addEventListener === "function") {
    externalAbortHandler = () => dispose();
    if (signal.aborted) dispose();
    else signal.addEventListener("abort", externalAbortHandler, { once: true });
  }

  return { show, getState, dispose, refreshLabels };
}
