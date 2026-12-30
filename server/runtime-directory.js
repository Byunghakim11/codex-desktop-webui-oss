import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

function sameDirectory(a, b) {
  return a.isDirectory() && b.isDirectory() && !a.isSymbolicLink() && !b.isSymbolicLink()
    && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

// Packaged Windows apps can resolve a LocalAppData child under LocalCache.
// Verify both directory identities before using that spelling for containment checks.
export async function verifiedRuntimeChild(dir, invalid) {
  const entry = await lstat(dir, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw invalid();
  const resolved = await realpath(dir);
  if (path.resolve(dir) === path.resolve(resolved)) return resolved;
  if (process.platform !== "win32" || path.basename(dir) !== path.basename(resolved)) throw invalid();
  const [parent, actualParent, actual] = await Promise.all(
    [path.dirname(dir), path.dirname(resolved), resolved].map(p => lstat(p, { bigint: true }))
  );
  if (!sameDirectory(parent, actualParent) || !sameDirectory(entry, actual)) throw invalid();
  return resolved;
}
