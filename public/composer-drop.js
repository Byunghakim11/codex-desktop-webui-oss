// Chat-pane file drop routing.
//
// This module only forwards dropped File objects to the caller's existing
// validation/upload pipeline. It never reads composer text or selection,
// mutates attachments, sends messages, starts RPCs or touches auth/LLM state.

const FILE_DRAG_TYPE = "Files";

function dragTypes(dataTransfer) {
  try {
    return dataTransfer?.types ? Array.from(dataTransfer.types) : [];
  } catch {
    return [];
  }
}

function hasFileDrag(dataTransfer) {
  try {
    if (dataTransfer?.files && dataTransfer.files.length > 0) return true;
  } catch {
    // Locked DataTransfer objects expose no file list; fall back to types.
  }
  return dragTypes(dataTransfer).includes(FILE_DRAG_TYPE);
}

function readFiles(dataTransfer) {
  try {
    return dataTransfer?.files ? Array.from(dataTransfer.files) : [];
  } catch {
    return [];
  }
}

function readFileItems(dataTransfer) {
  try {
    const items = dataTransfer?.items ? Array.from(dataTransfer.items) : [];
    return items.filter((item) => item && item.kind === "file");
  } catch {
    return [];
  }
}

function entryFor(item) {
  if (!item || typeof item.webkitGetAsEntry !== "function") return null;
  try {
    return item.webkitGetAsEntry();
  } catch {
    return null;
  }
}

// Directories are detected only through the synchronous webkitGetAsEntry
// check. createReader is never called, so folders are never walked.
function splitDropFiles(dataTransfer) {
  const files = readFiles(dataTransfer).filter(
    (file) => file && typeof file === "object" && typeof file.name === "string"
  );
  const items = readFileItems(dataTransfer);
  if (!items.length) return { files, rejected: [] };

  const accepted = [];
  const rejected = [];
  const length = Math.max(items.length, files.length);
  for (let index = 0; index < length; index += 1) {
    const item = items[index];
    const file = files[index];
    const entry = entryFor(item);
    if (entry && entry.isDirectory === true) {
      rejected.push({ name: String(entry.name || file?.name || ""), kind: "directory" });
      continue;
    }
    if (file) accepted.push(file);
  }
  return { files: accepted, rejected };
}

function safeCall(fn, ...args) {
  if (typeof fn !== "function") return;
  try {
    fn(...args);
  } catch {
    // Consumer failures must not break the drop listeners.
  }
}

export function installComposerFileDrop({
  chatPane,
  composer,
  onFiles,
  onRejected = () => {},
  document: doc = globalThis.document
} = {}) {
  let disposed = false;
  let depth = 0;
  let dragging = false;
  const seenEvents = new WeakSet();
  const bindings = [];

  function isInside(node) {
    if (!node) return false;
    try {
      return typeof chatPane?.contains === "function" ? chatPane.contains(node) === true : false;
    } catch {
      return false;
    }
  }

  function setDragging(next) {
    dragging = next;
    try {
      if (next) composer?.classList?.add?.("dragging");
      else composer?.classList?.remove?.("dragging");
    } catch {
      // A missing/frozen classList must not break routing.
    }
  }

  function reset() {
    depth = 0;
    setDragging(false);
  }

  // The same bubbling event may reach both the composer and the chat pane (or
  // be re-dispatched by another listener). Each event object is handled once;
  // a new drop event is a separate, intentional re-drop.
  function firstSighting(event) {
    if (!event || typeof event !== "object") return true;
    if (seenEvents.has(event)) return false;
    seenEvents.add(event);
    return true;
  }

  function handleDragEnter(event) {
    if (disposed || !hasFileDrag(event?.dataTransfer)) return;
    if (!firstSighting(event)) return;
    event.preventDefault?.();
    if (event.relatedTarget && isInside(event.relatedTarget)) {
      setDragging(true);
      return;
    }
    depth += 1;
    setDragging(true);
  }

  function handleDragOver(event) {
    if (disposed || !hasFileDrag(event?.dataTransfer)) return;
    event.preventDefault?.();
    try {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    } catch {
      // Some DataTransfer implementations are read-only.
    }
    setDragging(true);
  }

  function handleDragLeave(event) {
    if (disposed || !hasFileDrag(event?.dataTransfer)) return;
    if (!firstSighting(event)) return;
    if (event.relatedTarget && isInside(event.relatedTarget)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) setDragging(false);
  }

  function handleDrop(event) {
    if (!hasFileDrag(event?.dataTransfer)) return;
    event.preventDefault?.();
    const first = firstSighting(event);
    reset();
    if (disposed || !first) return;
    const { files, rejected } = splitDropFiles(event.dataTransfer);
    if (rejected.length) safeCall(onRejected, rejected, "drop");
    if (files.length) safeCall(onFiles, files, "drop");
  }

  // Document-level guard: only stops the browser from navigating to a dropped
  // file outside the chat pane. It never uploads and never stops propagation,
  // so the workspace file panel's own folder-drop handlers keep ownership.
  function handleDocumentDragOver(event) {
    if (disposed || !hasFileDrag(event?.dataTransfer)) return;
    event.preventDefault?.();
  }

  function handleDocumentDrop(event) {
    if (disposed || !hasFileDrag(event?.dataTransfer)) return;
    if (isInside(event.target)) return;
    event.preventDefault?.();
  }

  function handleBlur() {
    if (disposed) return;
    reset();
  }

  function add(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, handler, options);
    bindings.push({ target, type, handler, options });
  }

  const targets = [];
  if (chatPane) targets.push(chatPane);
  if (composer && composer !== chatPane) targets.push(composer);
  const nodeHandlers = [
    ["dragenter", handleDragEnter],
    ["dragover", handleDragOver],
    ["dragleave", handleDragLeave],
    ["drop", handleDrop]
  ];
  for (const target of targets) {
    for (const [type, handler] of nodeHandlers) add(target, type, handler);
  }
  add(doc, "dragover", handleDocumentDragOver);
  add(doc, "drop", handleDocumentDrop);
  add(doc, "blur", handleBlur, true);
  if (doc?.defaultView && doc.defaultView !== doc) add(doc.defaultView, "blur", handleBlur);

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const { target, type, handler, options } of bindings.splice(0)) {
      try {
        target.removeEventListener?.(type, handler, options);
      } catch {
        // Cleanup is best-effort; the disposed flag already gates handlers.
      }
    }
    reset();
  }

  return { dispose, reset, isDragging: () => dragging };
}
