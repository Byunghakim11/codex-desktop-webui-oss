const MAX_PATH_LENGTH = 4096;
const MAX_DOWNLOAD_BYTES = 2 * 1024 ** 3;

export function parseProjectFileLink(href) {
  if (typeof href !== "string" || href.length > MAX_PATH_LENGTH * 3) return null;
  let value = href.trim().split(/[?#]/, 1)[0];
  const fileUrl = /^file:\/\/\/(?!\/)/i.test(value);
  if (fileUrl) value = value.slice(7);
  try {
    value = decodeURIComponent(value).replaceAll("\\", "/");
  } catch {
    return null;
  }
  // Desktop app links may append one-based line and column numbers.
  value = value.replace(/\.[A-Za-z\d]{1,16}:\d+(?::\d+)?$/, match => match.split(":")[0]);
  if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  const drive = /^[A-Za-z]:\//.test(value);
  if (value.startsWith("./")) value = value.slice(2);
  const path = drive ? value.slice(3) : fileUrl && value.startsWith("/") ? value.slice(1) : value;
  if (!value || value.length > MAX_PATH_LENGTH || /[:\x00-\x1f\x7f]/.test(path) ||
      path.split("/").some(part => !part || part === "." || part === "..")) return null;
  const name = path.split("/").at(-1);
  if (!drive && !fileUrl && !/^[^.].*\.[A-Za-z\d]{1,16}$/.test(name)) return null;
  return { reference: value, name };
}

function checkCurrent(current) {
  if (!current()) throw new DOMException("Download context changed", "AbortError");
}

async function saveResponse(response, handle, current, signal) {
  let reader, writer, complete = false;
  try {
    if (response.type === "opaqueredirect") throw Object.assign(new Error("DOWNLOAD_ACCESS"), { status: 401 });
    if (response.status !== 200) throw Object.assign(new Error("DOWNLOAD_FAILED"), { status: response.status });
    const length = response.headers.get("content-length") || "";
    const size = Number(length);
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(size) || size > MAX_DOWNLOAD_BYTES ||
        !/^attachment(?:;|$)/i.test(response.headers.get("content-disposition") || "") ||
        response.headers.get("content-type")?.split(";", 1)[0] !== "application/octet-stream" ||
        (!response.body && size !== 0)) throw new Error("INVALID_DOWNLOAD");
    checkCurrent(current);
    signal.throwIfAborted();
    reader = response.body?.getReader();
    writer = await handle.createWritable();
    let total = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      checkCurrent(current);
      signal.throwIfAborted();
      total += value.byteLength;
      if (total > size) throw new Error("INVALID_DOWNLOAD_SIZE");
      await writer.write(value);
    }
    if (total !== size) throw new Error("INVALID_DOWNLOAD_SIZE");
    checkCurrent(current);
    signal.throwIfAborted();
    await writer.close();
    complete = true;
  } finally {
    if (!complete && writer) await writer.abort().catch(() => {});
    if (reader) {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    } else if (!complete) {
      await response.body?.cancel().catch(() => {});
    }
  }
}

export async function saveChatProjectFile({
  link, threadId, current, showPicker, resolveLink, resolveUrl,
  fetchFile = globalThis.fetch, browserDownload,
}) {
  let handle;
  try {
    checkCurrent(current);
    // The browser requires the picker to run before any asynchronous network I/O.
    if (typeof showPicker === "function") {
      try {
        handle = await showPicker({ suggestedName: link.name });
      } catch (error) {
        if (error?.name !== "SecurityError" && error?.name !== "NotAllowedError") throw error;
      }
    }
    checkCurrent(current);
    const signal = AbortSignal.timeout(600_000);
    const query = await resolveLink({ threadId, reference: link.reference }, signal);
    checkCurrent(current);
    const url = await resolveUrl(query, signal);
    checkCurrent(current);
    if (!handle) {
      browserDownload(url, link.name);
      return "browser";
    }
    const response = await fetchFile(url, { credentials: "same-origin", cache: "no-store", redirect: "manual", signal });
    await saveResponse(response, handle, current, signal);
    return "saved";
  } catch (error) {
    if (error?.name === "AbortError") return "cancelled";
    throw error;
  }
}
