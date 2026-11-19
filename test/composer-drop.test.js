import test from "node:test";
import assert from "node:assert/strict";

import { installComposerFileDrop } from "../public/composer-drop.js";

class FakeClassList {
  constructor() { this.names = new Set(); }
  add(...names) { for (const name of names) this.names.add(name); }
  remove(...names) { for (const name of names) this.names.delete(name); }
  contains(name) { return this.names.has(name); }
  toggle(name) { if (this.names.has(name)) { this.names.delete(name); return false; } this.names.add(name); return true; }
  toString() { return [...this.names].join(" "); }
}

class FakeNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.children = [];
    this.listeners = new Map();
    this.classList = new FakeClassList();
    this.isConnected = true;
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains?.(node) === true);
  }
  addEventListener(type, fn, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ fn, options });
  }
  removeEventListener(type, fn) {
    const entries = this.listeners.get(type) || [];
    this.listeners.set(type, entries.filter((entry) => entry.fn !== fn));
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    const path = [];
    let node = event.target;
    while (node) { path.push(node); node = node.parentNode; }
    for (const current of path) {
      event.currentTarget = current;
      const entries = [...(current.listeners.get(event.type) || [])];
      for (const { fn } of entries) {
        fn.call(current, event);
        if (event.propagationStopped) return event;
      }
    }
    return event;
  }
}

function makeDocument() {
  const doc = new FakeNode("#document", null);
  doc.defaultView = new FakeNode("window", doc);
  return doc;
}

function makeEvent(type, props = {}) {
  return {
    type,
    target: null,
    currentTarget: null,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...props
  };
}

function fakeFile(name, options = {}) {
  return { name, type: options.type || "", size: options.size ?? 12, __fakeFile: true };
}

function fileTransfer(files, options = {}) {
  return {
    files,
    types: options.types || (files.length ? ["Files"] : []),
    items: files.map((file, index) => ({
      kind: "file",
      webkitGetAsEntry: () => (options.entries?.[index] ?? { isDirectory: false, name: file.name })
    })),
    dropEffect: "none"
  };
}

function mount() {
  const doc = makeDocument();
  const chatPane = new FakeNode("main", doc);
  chatPane.className = "chat-pane";
  const messages = new FakeNode("section", doc);
  messages.className = "messages";
  const composer = new FakeNode("form", doc);
  composer.className = "composer";
  const textarea = new FakeNode("textarea", doc);
  textarea.value = "";
  textarea.selectionStart = 0;
  chatPane.appendChild(messages);
  chatPane.appendChild(composer);
  composer.appendChild(textarea);
  doc.appendChild(chatPane);
  return { doc, chatPane, messages, composer, textarea };
}

test("nested dragenter/dragleave uses depth and relatedTarget and clears hover", () => {
  const { doc, chatPane, messages, composer, textarea } = mount();
  let uploads = 0;
  const handle = installComposerFileDrop({ chatPane, composer, onFiles: () => { uploads += 1; }, document: doc });
  const dt = fileTransfer([fakeFile("a.xlsx")]);

  const enter = makeEvent("dragenter", { dataTransfer: dt, relatedTarget: null });
  messages.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.equal(composer.classList.contains("dragging"), true);
  assert.equal(handle.isDragging(), true);

  const enterInner = makeEvent("dragenter", { dataTransfer: dt, relatedTarget: messages });
  textarea.dispatchEvent(enterInner);
  assert.equal(enterInner.defaultPrevented, true);
  assert.equal(composer.classList.contains("dragging"), true);

  const leaveInner = makeEvent("dragleave", { dataTransfer: dt, relatedTarget: textarea });
  messages.dispatchEvent(leaveInner);
  assert.equal(composer.classList.contains("dragging"), true);

  const leaveOuter = makeEvent("dragleave", { dataTransfer: dt, relatedTarget: null });
  textarea.dispatchEvent(leaveOuter);
  assert.equal(composer.classList.contains("dragging"), false);
  assert.equal(handle.isDragging(), false);
  assert.equal(uploads, 0);
});

test("file drop anywhere in the chat pane delegates once and leaves composer text/selection alone", () => {
  const { doc, chatPane, messages, composer, textarea } = mount();
  textarea.value = "keep me";
  textarea.selectionStart = 3;
  textarea.selectionEnd = 5;
  const calls = [];
  const rejected = [];
  installComposerFileDrop({
    chatPane,
    composer,
    onFiles: (files, source) => calls.push([files, source]),
    onRejected: (items, source) => rejected.push([items, source]),
    document: doc
  });

  const pdf = fakeFile("report.pdf", { type: "application/pdf" });
  const event = makeEvent("drop", { dataTransfer: fileTransfer([pdf]) });
  messages.dispatchEvent(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], "drop");
  assert.deepEqual(calls[0][0].map((file) => file.name), ["report.pdf"]);
  assert.equal(rejected.length, 0);
  assert.equal(textarea.value, "keep me");
  assert.equal(textarea.selectionStart, 3);
  assert.equal(textarea.selectionEnd, 5);
  assert.equal(composer.classList.contains("dragging"), false);
});

test("one bubbling drop event reaching composer and chat pane handlers uploads once", () => {
  const { doc, chatPane, composer } = mount();
  const calls = [];
  installComposerFileDrop({
    chatPane,
    composer,
    onFiles: (files, source) => calls.push([files, source]),
    document: doc
  });

  const event = makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("a.xlsx")]) });
  composer.dispatchEvent(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], "drop");
});

test("separate intentional re-drop events each upload once", () => {
  const { doc, chatPane, composer } = mount();
  const calls = [];
  installComposerFileDrop({
    chatPane,
    composer,
    onFiles: (files, source) => calls.push([files, source]),
    document: doc
  });

  composer.dispatchEvent(makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("one.png", { type: "" })]) }));
  composer.dispatchEvent(makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("two.txt", { type: "text/plain" })]) }));

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(([files]) => files[0].name), ["one.png", "two.txt"]);
});

test("document guard blocks outside file navigation without uploading or breaking the folder panel", () => {
  const { doc, chatPane, composer } = mount();
  const panel = new FakeNode("aside", doc);
  doc.appendChild(panel);
  let panelDrops = 0;
  panel.addEventListener("drop", (event) => {
    panelDrops += 1;
    event.preventDefault();
    event.stopPropagation();
  });
  let uploads = 0;
  let rejected = 0;
  installComposerFileDrop({
    chatPane,
    composer,
    onFiles: () => { uploads += 1; },
    onRejected: () => { rejected += 1; },
    document: doc
  });

  const panelEvent = makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("folder")]) });
  panel.dispatchEvent(panelEvent);
  assert.equal(panelDrops, 1);
  assert.equal(panelEvent.defaultPrevented, true);
  assert.equal(uploads, 0);
  assert.equal(rejected, 0);

  const outside = new FakeNode("div", doc);
  doc.appendChild(outside);
  const outsideEvent = makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("outside.txt")]) });
  outside.dispatchEvent(outsideEvent);
  assert.equal(outsideEvent.defaultPrevented, true);
  assert.equal(uploads, 0);
  assert.equal(rejected, 0);
});

test("directories are rejected with webkitGetAsEntry and never walked", () => {
  const { doc, chatPane, composer } = mount();
  let walked = 0;
  const folderEntry = { isDirectory: true, name: "folder", createReader() { walked += 1; } };
  const fileEntry = { isDirectory: false, name: "notes.txt" };
  const dt = fileTransfer(
    [fakeFile("folder"), fakeFile("notes.txt", { type: "text/plain" }), fakeFile("blank.bin", { type: "" })],
    { entries: [folderEntry, fileEntry, { isDirectory: false, name: "blank.bin" }] }
  );
  const accepted = [];
  const rejected = [];
  installComposerFileDrop({
    chatPane,
    composer,
    onFiles: (files, source) => accepted.push([files, source]),
    onRejected: (items, source) => rejected.push([items, source]),
    document: doc
  });

  const event = makeEvent("drop", { dataTransfer: dt });
  chatPane.dispatchEvent(event);

  assert.equal(accepted.length, 1);
  assert.equal(accepted[0][1], "drop");
  assert.deepEqual(accepted[0][0].map((file) => file.name), ["notes.txt", "blank.bin"]);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0][1], "drop");
  assert.equal(rejected[0][0].length, 1);
  assert.equal(rejected[0][0][0].name, "folder");
  assert.equal(rejected[0][0][0].kind, "directory");
  assert.equal(walked, 0);
});

test("ordinary text and URL drags are not intercepted", () => {
  const { doc, chatPane, composer } = mount();
  let uploads = 0;
  installComposerFileDrop({ chatPane, composer, onFiles: () => { uploads += 1; }, document: doc });
  const dt = { files: [], types: ["text/plain", "text/uri-list"], items: [] };

  const over = makeEvent("dragover", { dataTransfer: dt });
  chatPane.dispatchEvent(over);
  assert.equal(over.defaultPrevented, false);
  assert.equal(composer.classList.contains("dragging"), false);

  const drop = makeEvent("drop", { dataTransfer: dt });
  composer.dispatchEvent(drop);
  assert.equal(drop.defaultPrevented, false);
  assert.equal(uploads, 0);
});

test("file drag with an empty file list is blocked without uploading", () => {
  const { doc, chatPane, composer } = mount();
  let uploads = 0;
  let rejected = 0;
  installComposerFileDrop({
    chatPane,
    composer,
    onFiles: () => { uploads += 1; },
    onRejected: () => { rejected += 1; },
    document: doc
  });

  const event = makeEvent("drop", { dataTransfer: { files: [], types: ["Files"], items: [] } });
  chatPane.dispatchEvent(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(uploads, 0);
  assert.equal(rejected, 0);
  assert.equal(composer.classList.contains("dragging"), false);
});

test("window blur clears hover and dispose removes every listener", () => {
  const { doc, chatPane, composer } = mount();
  let uploads = 0;
  const handle = installComposerFileDrop({ chatPane, composer, onFiles: () => { uploads += 1; }, document: doc });

  chatPane.dispatchEvent(makeEvent("dragenter", { dataTransfer: fileTransfer([fakeFile("a.xlsx")]), relatedTarget: null }));
  assert.equal(composer.classList.contains("dragging"), true);
  doc.defaultView.dispatchEvent(makeEvent("blur"));
  assert.equal(composer.classList.contains("dragging"), false);

  handle.dispose();
  assert.equal(handle.isDragging(), false);
  const drop = makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("a.xlsx")]) });
  composer.dispatchEvent(drop);
  assert.equal(uploads, 0);
  assert.equal(drop.defaultPrevented, false);

  const outside = new FakeNode("div", doc);
  doc.appendChild(outside);
  const outsideDrop = makeEvent("drop", { dataTransfer: fileTransfer([fakeFile("x.txt")]) });
  outside.dispatchEvent(outsideDrop);
  assert.equal(outsideDrop.defaultPrevented, false);

  handle.dispose();
});
