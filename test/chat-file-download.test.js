import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { Readable, PassThrough } from "node:stream";
import { ProjectFiles } from "../server/project-files.js";
import { serveProjectFiles } from "../server/project-files-http.js";
import { parseProjectFileLink, saveChatProjectFile } from "../public/chat-file-download.js";

test("only local file references are upgraded, including encoded paths and line anchors", () => {
  for (const [href, expected] of [
    ["C:/Project/output/%EA%B2%80%EC%A6%9D%20%EA%B2%B0%EA%B3%BC.md", "C:/Project/output/검증 결과.md"],
    ["file:///C:/Project/output/report.md#L2", "C:/Project/output/report.md"],
    ["/C:/Project/output/report.md:12:3", "C:/Project/output/report.md"],
    ["./output/report.zip", "output/report.zip"],
    ["output/a%23b.pdf", "output/a#b.pdf"],
  ]) assert.equal(parseProjectFileLink(href)?.reference, expected);
  for (const href of [
    "https://example.com/output/report.pdf", "mailto:team@example.com", "javascript:bad.pdf",
    "file://remote/share/report.pdf", "//remote/report.pdf", "/api/project-files/download",
    "../report.pdf", "output/%2e%2e/report.pdf", "C:/Project/output//bad.pdf", "C:relative.pdf",
    "output/report.pdf:stream", "output/a%00b.pdf",
  ]) assert.equal(parseProjectFileLink(href), null, href);
});

test("link resolution pins the native project root and refuses other roots and hidden files", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-link-project-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const canonical = await fs.realpath(root);
  const files = new ProjectFiles({ readThread: async threadId => ({ id: threadId, cwd: canonical }) });
  const scope = { id: "scope-a" };
  const query = await files.resolveDownloadLink(scope, { threadId: "thread-a", reference: path.join(canonical, "output", "검증 결과.md").replaceAll("\\", "/") });
  assert.equal(query.path, "output/검증 결과.md");
  assert.equal(query.threadId, "thread-a");
  assert.match(query.rootRevision, /^[a-f0-9]{64}$/);
  if (process.platform === "win32") {
    const differentlyCasedRoot = path.join(path.dirname(canonical), path.basename(canonical).toUpperCase());
    const reference = path.join(differentlyCasedRoot, "output", "검증 결과.md").replaceAll("\\", "/");
    const actual = await fs.realpath(differentlyCasedRoot).catch(() => null);
    if (actual === canonical) {
      assert.deepEqual(await files.resolveDownloadLink(scope, { threadId: "thread-a", reference }), query);
    } else {
      await assert.rejects(files.resolveDownloadLink(scope, { threadId: "thread-a", reference }), { status: 403 });
    }
  }
  for (const reference of ["../report.md", "docs/.env.txt/../report.md", ".git/config", path.join(canonical + "-another", "report.md").replaceAll("\\", "/")]) {
    await assert.rejects(files.resolveDownloadLink(scope, { threadId: "thread-a", reference }), error => [400, 403].includes(error.status));
  }
  await assert.rejects(files.resolveDownloadLink({ id: "narrow", threadFilterCwds: [path.dirname(canonical) + "-other"] }, { threadId: "thread-a", reference: "report.md" }));
});

test("the HTTP route requires a signed-in scope and accepts only the two link fields", async () => {
  const resolved = { threadId: "thread-a", path: "output/report.pdf", rootRevision: "revision-a" };
  let calls = 0;
  const files = { async resolveDownloadLink(scope, input) {
    assert.equal(scope.id, "scope-a");
    assert.deepEqual(input, { threadId: "thread-a", reference: "output/report.pdf" });
    calls++;
    return resolved;
  } };
  const request = async (scope, body, withHeader = true) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = "POST";
    req.headers = { "content-type": "application/json", ...(withHeader ? { "x-codex-files": "1" } : {}) };
    const res = new PassThrough();
    res.setHeader = () => {};
    res.writeHead = status => { res.statusCode = status; };
    const chunks = [];
    res.on("data", chunk => chunks.push(chunk));
    await serveProjectFiles(req, res, new URL("https://example.invalid/api/project-files/download-link"), scope, files);
    return { status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) };
  };
  const body = { threadId: "thread-a", reference: "output/report.pdf" };
  assert.equal((await request(null, body)).status, 401);
  assert.equal((await request({ id: "scope-a" }, body, false)).status, 400);
  assert.equal((await request({ id: "scope-a" }, { ...body, rootRevision: "unexpected" })).status, 400);
  assert.deepEqual(await request({ id: "scope-a" }, body), { status: 200, body: resolved });
  assert.equal(calls, 1);
});

function transferFixture({ body = new Uint8Array([1, 2, 3]), size = "3", status = 200 } = {}) {
  const calls = [];
  const writable = {
    async write(chunk) { calls.push(["write", ...chunk]); },
    async close() { calls.push("close"); },
    async abort() { calls.push("abort"); },
  };
  const input = {
    link: { reference: "output/검증 결과.md", name: "검증 결과.md" },
    threadId: "thread-a",
    current: () => true,
    showPicker: async options => {
      calls.push(["picker", options.suggestedName]);
      return { async createWritable() { calls.push("create"); return writable; } };
    },
    resolveLink: async request => {
      calls.push(["resolve", request.threadId, request.reference]);
      return { threadId: "thread-a", path: "output/검증 결과.md", rootRevision: "revision-a" };
    },
    resolveUrl: async () => "/api/project-files/download?ticket=fixture",
    fetchFile: async () => {
      calls.push("fetch");
      return new Response(body, { status, headers: { "Content-Disposition": 'attachment; filename="fixture"', "Content-Type": "application/octet-stream", "Content-Length": size } });
    },
    browserDownload: () => calls.push("browser"),
  };
  return { calls, input };
}

test("the save picker opens before file I/O and closes only after saving the complete bytes", async () => {
  const { calls, input } = transferFixture();
  const result = saveChatProjectFile(input);
  assert.deepEqual(calls, [["picker", "검증 결과.md"]]);
  assert.equal(await result, "saved");
  assert.deepEqual(calls, [["picker", "검증 결과.md"], ["resolve", "thread-a", "output/검증 결과.md"], "fetch", "create", ["write", 1, 2, 3], "close"]);
});

test("cancel or changed conversation before download starts performs no transfer", async () => {
  const { calls, input } = transferFixture();
  const canceled = await saveChatProjectFile({ ...input, showPicker: async () => { throw new DOMException("cancel", "AbortError"); } });
  assert.equal(canceled, "cancelled");
  assert.deepEqual(calls, []);
  let current = true;
  const changed = await saveChatProjectFile({ ...input, current: () => current, showPicker: async opts => { const handle = await input.showPicker(opts); current = false; return handle; } });
  assert.equal(changed, "cancelled");
  assert.deepEqual(calls, [["picker", "검증 결과.md"]]);
});

test("truncated and rejected downloads never commit a local file", async () => {
  const malformed = transferFixture({ size: "4" });
  await assert.rejects(saveChatProjectFile(malformed.input));
  assert.ok(malformed.calls.includes("abort"));
  assert.ok(!malformed.calls.includes("close"));
  const blocked = transferFixture({ status: 401 });
  await assert.rejects(saveChatProjectFile(blocked.input), { status: 401 });
  assert.ok(!blocked.calls.includes("create"));
});

test("unsupported pickers use the verified normal browser handoff", async () => {
  const { calls, input } = transferFixture();
  assert.equal(await saveChatProjectFile({ ...input, showPicker: undefined }), "browser");
  assert.deepEqual(calls, [["resolve", "thread-a", "output/검증 결과.md"], "browser"]);
});
