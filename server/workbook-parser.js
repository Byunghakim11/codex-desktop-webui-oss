import yauzl from "yauzl";
import saxes from "saxes";

const { SaxesParser } = saxes;

const MIB = 1024 * 1024;
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const ERROR_CODES = new Set(["WORKBOOK_INVALID", "WORKBOOK_UNSUPPORTED", "WORKBOOK_LIMIT", "ABORTED"]);

export const WORKBOOK_LIMITS = Object.freeze({
  maxSheets: 100,
  maxCompressedBytes: 25 * MIB,
  maxTotalInflatedBytes: 100 * MIB,
  maxEntries: 2048,
  maxPartBytes: 10 * MIB,
  maxSharedStrings: 100000,
  maxSharedStringsBytes: 8 * MIB,
  maxXmlTokens: 1000000,
  maxCellTextChars: 32768,
  maxVisitedCells: 500000,
  maxOutputBytes: 512 * 1024,
  maxRowCount: 200,
  maxColumnCount: 50,
  defaultRowCount: 100,
  defaultColumnCount: 30,
  maxEntryNameChars: 4096,
  maxSheetNameChars: 1024
});

const SHEET_STATES = new Set(["visible", "hidden", "veryHidden"]);
const XML_CHUNK_BYTES = 64 * 1024;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return codedError("WORKBOOK_INVALID", message);
}

function unsupported(message) {
  return codedError("WORKBOOK_UNSUPPORTED", message);
}

function limited(message) {
  return codedError("WORKBOOK_LIMIT", message);
}

function aborted() {
  return codedError("ABORTED", "Workbook parsing was aborted.");
}

function isCodedError(error) {
  return Boolean(error && ERROR_CODES.has(error.code));
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw aborted();
}

function resolveLimits(overrides) {
  const limits = { ...WORKBOOK_LIMITS };
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return limits;
  for (const key of Object.keys(WORKBOOK_LIMITS)) {
    const value = overrides[key];
    if (Number.isInteger(value) && value > 0) {
      limits[key] = Math.min(WORKBOOK_LIMITS[key], value);
    }
  }
  return limits;
}

function normalizeRequest(request, limits) {
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    throw invalid("Workbook request must be an object.");
  }
  let sheet;
  if (request.sheet !== undefined) {
    if (typeof request.sheet !== "string" || request.sheet.length === 0) {
      throw invalid("Workbook sheet name is invalid.");
    }
    if (request.sheet.length > limits.maxSheetNameChars) {
      throw invalid("Workbook sheet name is too long.");
    }
    sheet = request.sheet;
  }

  const defaultRowCount = Math.min(limits.defaultRowCount, limits.maxRowCount);
  const defaultColumnCount = Math.min(limits.defaultColumnCount, limits.maxColumnCount);
  const rowStart=requestInteger(request.rowStart,1,1048576,"rowStart");
  const columnStart=requestInteger(request.columnStart,1,16384,"columnStart");
  return {
    sheet,
    rowStart,
    columnStart,
    rowCount: Math.min(requestInteger(request.rowCount, defaultRowCount, limits.maxRowCount, "rowCount"),1048576-rowStart+1),
    columnCount: Math.min(requestInteger(request.columnCount, defaultColumnCount, limits.maxColumnCount, "columnCount"),16384-columnStart+1)
  };
}

function requestInteger(value, fallback, maximum, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw invalid(`Workbook request ${label} is out of bounds.`);
  }
  return value;
}

function asBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

function openZip(buffer) {
  return new Promise((resolve, reject) => {
    try {
      yauzl.fromBuffer(buffer, {
        lazyEntries: true,
        validateEntrySizes: true,
        strictFileNames: true
      }, (error, zipfile) => {
        if (error) reject(error);
        else resolve(zipfile);
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function openArchive(buffer, signal) {
  throwIfAborted(signal);
  try {
    const zipfile = await openZip(buffer);
    zipfile.on("error", () => {
      // Iterator promises carry real failures; this only prevents an
      // unhandled "error" event after an early close.
    });
    return zipfile;
  } catch (error) {
    throwIfAborted(signal);
    if (isCodedError(error)) throw error;
    throw invalid("Archive is not a valid ZIP container.");
  }
}

function closeArchive(zipfile) {
  try {
    zipfile.close();
  } catch {
    // The archive is already closed or was opened from a buffer.
  }
}

function mapArchiveError(error, signal) {
  throwIfAborted(signal);
  if (isCodedError(error)) throw error;
  throw invalid("Archive is not a valid ZIP container.");
}

function isSymlinkEntry(entry) {
  const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
  return mode === 0xa000;
}

function validateEntryMetadata(entry, limits) {
  const name = entry.fileName;
  if (typeof name !== "string" || name.length === 0) {
    throw invalid("Archive entry name is invalid.");
  }
  if (name.length > limits.maxEntryNameChars) {
    throw limited("Archive entry name is too long.");
  }
  if (name.includes("\u0000") || name.includes("\\") || /^[A-Za-z]:/.test(name) || name.startsWith("/")) {
    throw invalid("Archive entry path is unsafe.");
  }
  const entryPath=name.endsWith("/")?name.slice(0,-1):name;
  for (const segment of entryPath.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw invalid("Archive entry path is unsafe.");
    }
  }
  if (entry.isEncrypted()) {
    throw unsupported("Encrypted archives are not supported.");
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw unsupported("Archive compression method is not supported.");
  }
  if (typeof entry.canDecodeFileData === "function" && !entry.canDecodeFileData()) {
    throw unsupported("Archive entry encoding is not supported.");
  }
  if (isSymlinkEntry(entry)) {
    throw invalid("Archive symlink entries are not allowed.");
  }
  if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
    throw invalid("Archive entry size is invalid.");
  }
  if(name.endsWith("/")&&entry.uncompressedSize!==0)throw invalid("Archive directory entry has content.");
}

async function listArchiveEntries(buffer, limits, signal) {
  const zipfile = await openArchive(buffer, signal);
  const entries = new Map();
  const seenNames = new Set();
  let count = 0;
  let declaredTotal = 0;
  try {
    for await (const entry of zipfile.eachEntry()) {
      throwIfAborted(signal);
      count++;
      if (count > limits.maxEntries) throw limited("Archive has too many entries.");
      validateEntryMetadata(entry, limits);
      declaredTotal += entry.uncompressedSize;
      if (declaredTotal > limits.maxTotalInflatedBytes) {
        throw limited("Archive declares too much inflated data.");
      }
      if (entry.fileName.endsWith("/")) continue;
      const key = entry.fileName.toLowerCase();
      if (seenNames.has(key)) throw invalid("Archive contains duplicate entries.");
      seenNames.add(key);
      entries.set(entry.fileName, {
        name: entry.fileName,
        uncompressedSize: entry.uncompressedSize,
        compressedSize: entry.compressedSize
      });
    }
  } catch (error) {
    mapArchiveError(error, signal);
  } finally {
    closeArchive(zipfile);
  }
  return entries;
}

function readEntryBuffer(zipfile, entry, metadata, limits, readState, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stream;
    let onAbort;

    const cleanup = () => {
      if (!onAbort || !signal || typeof signal.removeEventListener !== "function") return;
      signal.removeEventListener("abort", onAbort);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (stream) {
        try {
          stream.destroy();
        } catch {
          // Ignore secondary stream failures while unwinding.
        }
      }
      reject(error);
    };

    const abortReader = () => fail(aborted());

    if (signal && signal.aborted) {
      fail(aborted());
      return;
    }

    zipfile.openReadStream(entry, (error, readStream) => {
      if (error) {
        if (signal && signal.aborted) reject(aborted());
        else reject(invalid("Archive entry could not be read."));
        return;
      }
      if (settled) {
        readStream.destroy();
        return;
      }
      if (signal && signal.aborted) {
        readStream.destroy();
        reject(aborted());
        return;
      }
      stream = readStream;
      const chunks = [];
      let bytes = 0;

      onAbort = abortReader;
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      stream.on("data", (chunk) => {
        if (settled) return;
        try {
          throwIfAborted(signal);
          bytes += chunk.length;
          readState.actualInflated += chunk.length;
          if (bytes > limits.maxPartBytes || readState.actualInflated > limits.maxTotalInflatedBytes) {
            throw limited("Workbook part exceeds the inflated data limit.");
          }
          if (bytes > metadata.uncompressedSize) {
            throw limited("Archive entry inflates beyond its declared size.");
          }
          chunks.push(chunk);
        } catch (streamError) {
          fail(isCodedError(streamError) ? streamError : invalid("Archive entry could not be read."));
        }
      });
      stream.once("error", (streamError) => {
        if (signal && signal.aborted) {
          fail(aborted());
        } else if (/too many bytes in the stream/i.test(String(streamError?.message || ""))) {
          fail(limited("Archive entry inflates beyond its declared size."));
        } else {
          fail(invalid("Archive entry could not be read."));
        }
      });
      stream.once("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks, bytes));
      });
    });
  });
}

async function readParts(buffer, names, metadata, limits, readState, signal) {
  const wanted = new Set(names);
  const found = new Map();
  if (wanted.size === 0) return found;
  const zipfile = await openArchive(buffer, signal);
  try {
    for await (const entry of zipfile.eachEntry()) {
      throwIfAborted(signal);
      if (!wanted.has(entry.fileName)) continue;
      const partMetadata = metadata.get(entry.fileName);
      if (!partMetadata) continue;
      if (partMetadata.uncompressedSize > limits.maxPartBytes) {
        throw limited("Workbook part exceeds the inflated data limit.");
      }
      const part = await readEntryBuffer(zipfile, entry, partMetadata, limits, readState, signal);
      found.set(entry.fileName, part);
      wanted.delete(entry.fileName);
      if (wanted.size === 0) break;
    }
  } catch (error) {
    mapArchiveError(error, signal);
  } finally {
    closeArchive(zipfile);
  }
  for (const name of names) {
    if (!found.has(name)) throw unsupported("Workbook is missing a required part.");
  }
  return found;
}

function attribute(tag, local, uri) {
  for (const value of Object.values(tag.attributes || {})) {
    if (!value || typeof value !== "object") continue;
    if (value.local !== local) continue;
    if (uri === undefined) {
      if (value.uri) continue;
    } else if (value.uri !== uri) {
      continue;
    }
    return value.value;
  }
  return undefined;
}

function createXmlReader({ limits, xmlState, onOpen, onClose, onTextComplete }) {
  const parser = new SaxesParser({ xmlns: true });
  let textTag = null;
  let textParts = [];
  let textChars = 0;

  const countToken = () => {
    xmlState.tokens++;
    if (xmlState.tokens > limits.maxXmlTokens) {
      throw limited("Workbook XML has too many tokens.");
    }
  };

  const appendText = (text) => {
    if (text.length > limits.maxCellTextChars) {
      throw limited("Workbook text exceeds the character limit.");
    }
    if (textTag === null) return;
    textChars += text.length;
    if (textChars > limits.maxCellTextChars) {
      throw limited("Workbook text exceeds the character limit.");
    }
    textParts.push(text);
  };

  parser.on("opentag", (tag) => {
    countToken();
    if (onOpen) onOpen(tag);
    if (tag.local === "t" || tag.local === "f" || tag.local === "v") {
      if (textTag !== null) throw invalid("Workbook XML contains nested text elements.");
      textTag = tag.local;
      textParts = [];
      textChars = 0;
    }
  });

  parser.on("text", (text) => {
    countToken();
    appendText(text);
  });

  parser.on("cdata", (text) => {
    countToken();
    appendText(text);
  });

  parser.on("closetag", (tag) => {
    countToken();
    if (textTag !== null && tag.local === textTag) {
      const text = textParts.join("");
      textTag = null;
      textParts = [];
      textChars = 0;
      if (onTextComplete) onTextComplete(tag.local, text);
    }
    if (onClose) onClose(tag);
  });

  parser.on("doctype", () => {
    countToken();
    throw invalid("DOCTYPE declarations are not allowed.");
  });

  parser.on("processinginstruction", () => {
    countToken();
  });

  parser.on("comment", () => {
    countToken();
  });

  parser.on("error", () => {
    throw invalid("Workbook XML is malformed.");
  });

  return parser;
}

function feedXml(reader, buffer, signal) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let offset = 0; offset < buffer.length; offset += XML_CHUNK_BYTES) {
    throwIfAborted(signal);
    let text;
    try {
      text = decoder.decode(buffer.subarray(offset, offset + XML_CHUNK_BYTES), { stream: true });
    } catch {
      throw invalid("Workbook XML is not valid UTF-8.");
    }
    if (text) reader.write(text);
  }
  throwIfAborted(signal);
  let tail;
  try {
    tail = decoder.decode();
  } catch {
    throw invalid("Workbook XML is not valid UTF-8.");
  }
  if (tail) reader.write(tail);
  reader.close();
}

function parseXml(buffer, options, signal) {
  const reader = createXmlReader(options);
  try {
    feedXml(reader, buffer, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (isCodedError(error)) throw error;
    throw invalid("Workbook XML is malformed.");
  }
}

function isMacroContentType(contentType) {
  const lower = String(contentType).toLowerCase();
  return lower.includes("macroenabled") || lower.includes("vba") || lower.includes("ms-excel.sheet.binary");
}

function parseContentTypes(buffer, limits, xmlState, signal) {
  const contentTypes = [];
  parseXml(buffer, {
    limits,
    xmlState,
    onOpen(tag) {
      if (tag.local === "Override" || tag.local === "Default") {
        const contentType = attribute(tag, "ContentType");
        if (contentType) contentTypes.push(contentType);
      }
    }
  }, signal);
  for (const contentType of contentTypes) {
    if (isMacroContentType(contentType)) {
      throw unsupported("Macro-enabled workbooks are not supported.");
    }
  }
}

function resolvePartPath(baseDir, target) {
  if (typeof target !== "string" || target.length === 0) {
    throw invalid("Workbook relationship target is invalid.");
  }
  if (target.includes("\u0000") || target.includes("\\")) {
    throw invalid("Workbook relationship target is unsafe.");
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("//") || target.includes("?") || target.includes("#")) {
    throw invalid("Workbook relationship target is unsafe.");
  }
  let decoded;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    throw invalid("Workbook relationship target is invalid.");
  }
  if (decoded.includes("\u0000") || decoded.includes("\\") || decoded.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(decoded)) {
    throw invalid("Workbook relationship target is unsafe.");
  }
  const packageAbsolute=decoded.startsWith("/");
  const targetSegments = (packageAbsolute?decoded.slice(1):decoded).split("/");
  for (const segment of targetSegments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw invalid("Workbook relationship target is unsafe.");
    }
  }
  const baseSegments = !packageAbsolute&&baseDir ? baseDir.split("/").filter(Boolean) : [];
  return [...baseSegments, ...targetSegments].join("/");
}

function parseRelationships(buffer, baseDir, limits, xmlState, signal) {
  const relationships = [];
  const ids = new Set();
  parseXml(buffer, {
    limits,
    xmlState,
    onOpen(tag) {
      if (tag.local !== "Relationship") return;
      const id = attribute(tag, "Id");
      const target = attribute(tag, "Target");
      const type = attribute(tag, "Type");
      const targetMode = attribute(tag, "TargetMode");
      if (!id || !target || !type) throw invalid("Workbook relationship is incomplete.");
      if (ids.has(id)) throw invalid("Workbook contains duplicate relationships.");
      ids.add(id);
      const external = typeof targetMode === "string" && targetMode.toLowerCase() === "external";
      if (!external && target.length > limits.maxEntryNameChars) {
        throw limited("Workbook relationship target is too long.");
      }
      relationships.push({
        id,
        type,
        target,
        external,
        path: external ? null : resolvePartPath(baseDir, target)
      });
    }
  }, signal);
  return relationships;
}

function partDirectory(partPath) {
  const index = partPath.lastIndexOf("/");
  return index < 0 ? "" : partPath.slice(0, index);
}

function relationshipPathFor(partPath) {
  const dir = partDirectory(partPath);
  const base = dir ? partPath.slice(dir.length + 1) : partPath;
  return `${dir ? `${dir}/` : ""}_rels/${base}.rels`;
}

function chooseWorkbookPath(relationships) {
  const officeDocument = relationships.filter((relationship) => relationship.type.endsWith("/officeDocument"));
  if (officeDocument.length > 1) throw invalid("Workbook has duplicate officeDocument relationships.");
  if (officeDocument.length === 0) return "xl/workbook.xml";
  const relationship = officeDocument[0];
  if (relationship.external) {
    throw unsupported("External officeDocument relationships are not supported.");
  }
  return relationship.path;
}

function parseWorkbookXml(buffer, limits, xmlState, signal) {
  const sheets = [];
  const names = new Set();
  let inSheets = false;
  parseXml(buffer, {
    limits,
    xmlState,
    onOpen(tag) {
      if (tag.local === "sheets") {
        inSheets = true;
        return;
      }
      if (!inSheets || tag.local !== "sheet") return;
      const name = attribute(tag, "name");
      if (typeof name !== "string" || name.length === 0) {
        throw invalid("Workbook sheet name is invalid.");
      }
      if (name.length > limits.maxSheetNameChars) {
        throw limited("Workbook sheet name is too long.");
      }
      const key = name.toLowerCase();
      if (names.has(key)) throw invalid("Workbook contains duplicate sheet names.");
      names.add(key);
      const state = attribute(tag, "state");
      const visibility = typeof state === "string" && SHEET_STATES.has(state) ? state : "visible";
      sheets.push({
        name,
        visibility,
        relId: attribute(tag, "id", REL_NS) ?? attribute(tag, "id")
      });
      if (sheets.length > limits.maxSheets) throw limited("Workbook has too many sheets.");
    },
    onClose(tag) {
      if (tag.local === "sheets") inSheets = false;
    }
  }, signal);
  if (sheets.length === 0) throw unsupported("Workbook contains no worksheets.");
  return sheets;
}

function analyzeWorkbookRelationships(relationships, sheets, selectedSheet) {
  const byId = new Map();
  let sharedStringsPath = null;
  for (const relationship of relationships) {
    if (byId.has(relationship.id)) throw invalid("Workbook contains duplicate relationships.");
    byId.set(relationship.id, relationship);
    if (relationship.type.endsWith("/worksheet") || relationship.type.endsWith("/sharedStrings")) {
      if (relationship.external) {
        throw unsupported("External workbook relationships are not supported.");
      }
    }
    if (!relationship.external && relationship.type.endsWith("/sharedStrings") && sharedStringsPath === null) {
      sharedStringsPath = relationship.path;
    }
  }
  if (!selectedSheet.relId) throw unsupported("Worksheet relationship is missing.");
  const sheetRelationship = byId.get(selectedSheet.relId);
  if (!sheetRelationship || sheetRelationship.external) {
    throw unsupported("Worksheet relationship is missing.");
  }
  if (!sheetRelationship.type.endsWith("/worksheet")) {
    throw unsupported("Selected sheet is not a supported worksheet.");
  }
  return { sheetPath: sheetRelationship.path, sharedStringsPath };
}

function parseSharedStrings(buffer, limits, xmlState, signal) {
  const strings = [];
  let inString = false;
  let parts = [];
  let textBytes = 0;
  let phoneticDepth=0;
  parseXml(buffer, {
    limits,
    xmlState,
    onOpen(tag) {
      if(tag.local==="rPh")phoneticDepth++;
      if (tag.local === "si") {
        inString = true;
        parts = [];
      }
    },
    onTextComplete(tag, text) {
      if (inString && tag === "t" && phoneticDepth===0) parts.push(text);
    },
    onClose(tag) {
      if(tag.local==="rPh")phoneticDepth--;
      if (tag.local !== "si") return;
      if (strings.length >= limits.maxSharedStrings) {
        throw limited("Workbook has too many shared strings.");
      }
      const value = parts.join("");
      if (value.length > limits.maxCellTextChars) {
        throw limited("Workbook shared string exceeds the character limit.");
      }
      textBytes += Buffer.byteLength(value, "utf8");
      if (textBytes > limits.maxSharedStringsBytes) {
        throw limited("Workbook shared string text exceeds the byte limit.");
      }
      strings.push(value);
      inString = false;
      parts = [];
    }
  }, signal);
  return strings;
}

function parseCellReference(ref) {
  const match = /^([A-Za-z]{1,3})([1-9][0-9]*)$/.exec(String(ref));
  if (!match) return null;
  let column = 0;
  for (const char of match[1].toUpperCase()) {
    column = column * 26 + (char.charCodeAt(0) - 64);
  }
  const row = Number(match[2]);
  if (!Number.isSafeInteger(row) || row < 1 || row > 1048576) return null;
  if (column < 1 || column > 16384) return null;
  return { row, column };
}

function columnName(column) {
  let value = column;
  let name = "";
  while (value > 0) {
    value--;
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

function parseDimension(ref) {
  const parts = String(ref).split(":");
  if (parts.length > 2) return null;
  const start = parseCellReference(parts[0]);
  const end = parseCellReference(parts.length === 2 ? parts[1] : parts[0]);
  if (!start || !end) return null;
  return {
    maxRow: Math.max(start.row, end.row),
    maxColumn: Math.max(start.column, end.column)
  };
}

function parseRowIndex(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) throw invalid("Worksheet row index is invalid.");
  const row = Number(value);
  if (!Number.isSafeInteger(row) || row < 1 || row > 1048576) {
    throw invalid("Worksheet row index is invalid.");
  }
  return row;
}

function parseSharedStringIndex(text, sharedStrings) {
  const trimmed = String(text).trim();
  if (!/^[0-9]+$/.test(trimmed)) throw invalid("Shared string index is invalid.");
  const index = Number(trimmed);
  if (!Number.isSafeInteger(index) || index < 0 || index >= sharedStrings.length) {
    throw invalid("Shared string index is out of range.");
  }
  return index;
}

function createOutputBudget(maxBytes) {
  let used = 0;
  return {
    addCell(cell) {
      used += Buffer.byteLength(JSON.stringify(cell), "utf8") + 8;
      if (used > maxBytes) throw limited("Workbook result exceeds the output limit.");
    },
    addText(text) {
      used += Buffer.byteLength(String(text), "utf8");
      if (used > maxBytes) throw limited("Workbook result exceeds the output limit.");
    }
  };
}

function parseWorksheet(buffer, sharedStrings, request, limits, xmlState, signal) {
  const pageRowEnd = request.rowStart + request.rowCount - 1;
  const pageColumnEnd = request.columnStart + request.columnCount - 1;
  const rows = new Map();
  const warnings = [];
  const warningSet = new Set();
  const budget = createOutputBudget(limits.maxOutputBytes);
  let declaredMaxRow = 0;
  let declaredMaxColumn = 0;
  let actualMaxRow = 0;
  let actualMaxColumn = 0;
  let visitedCells = 0;
  let currentRow = 0;
  let lastRow = 0;
  let nextColumn = 1;
  let currentCell = null;

  const addWarning = (text) => {
    if (warningSet.has(text)) return;
    warningSet.add(text);
    warnings.push(text);
    budget.addText(text);
  };

  const startRow = (tag) => {
    const rowAttribute = attribute(tag, "r");
    currentRow = rowAttribute === undefined
      ? (lastRow > 0 ? lastRow + 1 : 1)
      : parseRowIndex(rowAttribute);
    lastRow = currentRow;
    nextColumn = 1;
    currentCell = null;
  };

  const startCell = (tag) => {
    if (currentRow === 0) currentRow = lastRow > 0 ? lastRow : 1;
    visitedCells++;
    if (visitedCells > limits.maxVisitedCells) {
      throw limited("Worksheet exceeds the visited cell limit.");
    }
    const refAttribute = attribute(tag, "r");
    let row = currentRow;
    let column = nextColumn;
    if (refAttribute !== undefined) {
      const parsed = parseCellReference(refAttribute);
      if (!parsed) throw invalid("Worksheet cell reference is invalid.");
      row = parsed.row;
      column = parsed.column;
    }
    if (column < 1 || column > 16384) throw invalid("Worksheet cell reference is invalid.");
    nextColumn = column + 1;
    actualMaxRow = Math.max(actualMaxRow, row);
    actualMaxColumn = Math.max(actualMaxColumn, column);
    const selected = row >= request.rowStart && row <= pageRowEnd
      && column >= request.columnStart && column <= pageColumnEnd;
    currentCell = {
      ref: `${columnName(column)}${row}`,
      row,
      column,
      selected,
      declaredType: attribute(tag, "t"),
      styled: attribute(tag, "s") !== undefined,
      hasFormula: false,
      hasValue: false,
      formula: "",
      valueText: "",
      inlineParts: [],
      phoneticDepth: 0,
      inlineMode: false
    };
  };

  const finishCell = () => {
    const cell = currentCell;
    currentCell = null;
    if (!cell || !cell.selected) return;

    const declaredType = cell.declaredType;
    // Writers commonly emit an empty <v/> for an uncalculated numeric formula.
    // A cached string result may legitimately be empty; do not conflate them.
    const hasStoredValue=cell.hasValue&&(declaredType==="str"||cell.valueText.trim()!=="");
    let type = "number";
    let value = null;
    let warning;
    if (declaredType === "inlineStr" || cell.inlineParts.length > 0) {
      type = "inlineString";
      value = cell.inlineParts.join("");
      if (value.length > limits.maxCellTextChars) {
        throw limited("Worksheet cell text exceeds the character limit.");
      }
    } else if (declaredType === "s") {
      if (!cell.hasValue) throw invalid("Shared string cell is missing its value.");
      type = "sharedString";
      value = sharedStrings[parseSharedStringIndex(cell.valueText, sharedStrings)];
    } else if (declaredType === "b") {
      type = "boolean";
      const booleanText = cell.valueText.trim().toLowerCase();
      if(hasStoredValue&&!["0","1","true","false"].includes(booleanText))throw invalid("Worksheet boolean value is invalid.");
      value = hasStoredValue ? (booleanText === "1" || booleanText === "true") : null;
    } else if (declaredType === "e") {
      type = "error";
      value = hasStoredValue ? cell.valueText : null;
    } else if (declaredType === "str") {
      type = "string";
      value = hasStoredValue ? cell.valueText : null;
    } else if (declaredType === "d") {
      type = "date";
      value = hasStoredValue ? cell.valueText : null;
      warning = "Date cells are returned as raw values without date conversion.";
      addWarning(warning);
    } else {
      type = declaredType === undefined || declaredType === "n" ? "number" : "string";
      value = hasStoredValue ? cell.valueText : null;
    }

    if (!cell.hasValue && !cell.hasFormula && cell.inlineParts.length === 0) return;
    if (typeof value === "string" && value.length > limits.maxCellTextChars) {
      throw limited("Worksheet cell text exceeds the character limit.");
    }
    if (!warning && type === "number" && cell.styled) {
      warning = "Numeric cell formatting (including possible dates) is returned as raw values without conversion.";
      addWarning(warning);
    }

    const output = {
      ref: cell.ref,
      row: cell.row,
      column: cell.column,
      type,
      value,
      cached: cell.hasFormula ? hasStoredValue : false
    };
    if (cell.hasFormula) output.formula = cell.formula;
    if (warning) output.warning = warning;
    budget.addCell(output);

    let rowEntry = rows.get(cell.row);
    if (!rowEntry) {
      rowEntry = { index: cell.row, cells: [] };
      rows.set(cell.row, rowEntry);
    }
    rowEntry.cells.push(output);
  };

  parseXml(buffer, {
    limits,
    xmlState,
    onOpen(tag) {
      if (tag.local === "dimension") {
        const ref = attribute(tag, "ref");
        if (ref !== undefined) {
          const dimension = parseDimension(ref);
          if (dimension) {
            declaredMaxRow = Math.max(declaredMaxRow, dimension.maxRow);
            declaredMaxColumn = Math.max(declaredMaxColumn, dimension.maxColumn);
          } else {
            addWarning("Worksheet dimension could not be parsed.");
          }
        }
        return;
      }
      if (tag.local === "row") {
        startRow(tag);
        return;
      }
      if (tag.local === "c") {
        startCell(tag);
        return;
      }
      if (!currentCell) return;
      if(tag.local==="rPh")currentCell.phoneticDepth++;
      if (tag.local === "f") {
        if (currentCell.selected) currentCell.hasFormula = true;
      } else if (tag.local === "v") {
        if (currentCell.selected) currentCell.hasValue = true;
      } else if (tag.local === "is") {
        currentCell.inlineMode = true;
      }
    },
    onTextComplete(tag, text) {
      if (!currentCell || !currentCell.selected) return;
      if (tag === "f") {
        currentCell.hasFormula = true;
        currentCell.formula = text;
      } else if (tag === "v") {
        currentCell.hasValue = true;
        currentCell.valueText = text;
      } else if (tag === "t" && currentCell.inlineMode && currentCell.phoneticDepth===0) {
        currentCell.inlineParts.push(text);
      }
    },
    onClose(tag) {
      if(tag.local==="rPh"&&currentCell)currentCell.phoneticDepth--;
      if (tag.local === "c") {
        finishCell();
      } else if (tag.local === "is" && currentCell) {
        currentCell.inlineMode = false;
      }
    }
  }, signal);

  const outputRows = [...rows.values()]
    .sort((left, right) => left.index - right.index)
    .map((row) => ({
      index: row.index,
      cells: row.cells.sort((left, right) => left.column - right.column)
    }));

  return {
    rows: outputRows,
    warnings,
    hasMoreRows: declaredMaxRow > pageRowEnd || actualMaxRow > pageRowEnd,
    hasMoreColumns: declaredMaxColumn > pageColumnEnd || actualMaxColumn > pageColumnEnd
  };
}

export async function parseWorkbook(bytes, request = {}, options = {}) {
  const buffer = asBuffer(bytes);
  if (!buffer) throw invalid("Workbook input must be a Buffer or Uint8Array.");
  const safeOptions = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const limits = resolveLimits(safeOptions.limits);
  const signal = safeOptions.signal;
  throwIfAborted(signal);
  if (buffer.length > limits.maxCompressedBytes) {
    throw limited("Workbook archive exceeds the compressed size limit.");
  }
  const normalizedRequest = normalizeRequest(request, limits);
  const metadata = await listArchiveEntries(buffer, limits, signal);

  if (!metadata.has("[Content_Types].xml")) {
    throw unsupported("Workbook is missing its content types part.");
  }

  const xmlState = { tokens: 0 };
  const readState = { actualInflated: 0 };

  const rootParts = await readParts(
    buffer,
    metadata.has("_rels/.rels") ? ["[Content_Types].xml", "_rels/.rels"] : ["[Content_Types].xml"],
    metadata,
    limits,
    readState,
    signal
  );
  parseContentTypes(rootParts.get("[Content_Types].xml"), limits, xmlState, signal);
  const rootRelationships = rootParts.has("_rels/.rels")
    ? parseRelationships(rootParts.get("_rels/.rels"), "", limits, xmlState, signal)
    : [];
  const workbookPath = chooseWorkbookPath(rootRelationships);
  const workbookRelationshipsPath = relationshipPathFor(workbookPath);

  const workbookParts = await readParts(
    buffer,
    [workbookPath, workbookRelationshipsPath],
    metadata,
    limits,
    readState,
    signal
  );
  const sheets = parseWorkbookXml(workbookParts.get(workbookPath), limits, xmlState, signal);
  const workbookRelationships = parseRelationships(
    workbookParts.get(workbookRelationshipsPath),
    partDirectory(workbookPath),
    limits,
    xmlState,
    signal
  );
  let selectedSheet;
  if (normalizedRequest.sheet === undefined) {
    selectedSheet = sheets[0];
  } else {
    selectedSheet = sheets.find((sheet) => sheet.name === normalizedRequest.sheet);
    if (!selectedSheet) throw invalid("Workbook sheet was not found.");
  }
  const { sheetPath, sharedStringsPath } = analyzeWorkbookRelationships(
    workbookRelationships,
    sheets,
    selectedSheet
  );

  const sheetPartNames = sharedStringsPath ? [sheetPath, sharedStringsPath] : [sheetPath];
  const sheetParts = await readParts(
    buffer,
    sheetPartNames,
    metadata,
    limits,
    readState,
    signal
  );
  const sharedStrings = sharedStringsPath
    ? parseSharedStrings(sheetParts.get(sharedStringsPath), limits, xmlState, signal)
    : [];
  const worksheet = parseWorksheet(
    sheetParts.get(sheetPath),
    sharedStrings,
    normalizedRequest,
    limits,
    xmlState,
    signal
  );

  const result = {
    kind: "workbook",
    sheets: sheets.map((sheet) => ({ name: sheet.name, visibility: sheet.visibility })),
    sheet: selectedSheet.name,
    rows: worksheet.rows,
    rowStart: normalizedRequest.rowStart,
    columnStart: normalizedRequest.columnStart,
    rowCount: normalizedRequest.rowCount,
    columnCount: normalizedRequest.columnCount,
    hasMoreRows: worksheet.hasMoreRows,
    hasMoreColumns: worksheet.hasMoreColumns,
    warnings: worksheet.warnings
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > limits.maxOutputBytes) {
    throw limited("Workbook result exceeds the output limit.");
  }
  return result;
}
