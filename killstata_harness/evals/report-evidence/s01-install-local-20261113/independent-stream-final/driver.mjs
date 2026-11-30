// .cache/launcher-integration-review-20261113/stream-review/driver.ts
import fs from "node:fs";
import path2 from "node:path";
import { syncBuiltinESMExports } from "node:module";

// scripts/release-manifest.ts
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
var UV_VERSION = "0.11.26";
var UV_TARGETS = {
  "aarch64-apple-darwin": ["darwin", "arm64"],
  "x86_64-apple-darwin": ["darwin", "x64"],
  "aarch64-unknown-linux-gnu": ["linux", "arm64"],
  "x86_64-unknown-linux-gnu": ["linux", "x64"],
  "aarch64-unknown-linux-musl": ["linux", "arm64"],
  "x86_64-unknown-linux-musl": ["linux", "x64"]
};
var manifestName = "release-manifest.json";
var MAX_MANIFEST_BYTES = 4 * 1024 ** 2;
var MAX_METADATA_BYTES = 1024 ** 2;
var HASH_CHUNK_BYTES = 65536;
var digest = (b) => createHash("sha256").update(b).digest("hex");
var sha = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
var semver = (s) => typeof s === "string" && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(s);
var record = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
var relative = (s) => typeof s === "string" && s.length > 0 && !s.includes("\\") && !s.includes("\x00") && !path.isAbsolute(s) && s.split("/").every((x) => x !== "" && x !== "." && x !== "..");
function regular(file) {
  if (!existsSync(file))
    throw new Error(`Missing release asset: ${file}`);
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink())
    throw new Error(`Release asset must be a regular file: ${file}`);
  return st;
}
function filesIn(dir) {
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink())
    throw new Error(`Unsafe release directory: ${dir}`);
  return readdirSync(dir).sort().flatMap((n) => {
    const f = path.join(dir, n), st = lstatSync(f);
    if (st.isSymbolicLink())
      throw new Error(`Symbolic link release asset refused: ${f}`);
    if (st.isDirectory())
      return filesIn(f);
    if (!st.isFile())
      throw new Error(`Unsupported release asset type: ${f}`);
    return [f];
  });
}
async function verifyRelease(dir, options = {}) {
  const root = realpathSync(dir);
  if (regular(path.join(root, manifestName)).size > MAX_MANIFEST_BYTES)
    throw new Error("Release manifest size limit exceeded");
  const bytes = readFileSync(path.join(root, manifestName));
  if (bytes.length > MAX_MANIFEST_BYTES)
    throw new Error("Release manifest size limit exceeded");
  if (options.expectedManifestSha256 !== undefined && (!sha(options.expectedManifestSha256) || digest(bytes) !== options.expectedManifestSha256))
    throw new Error("Release manifest SHA-256 mismatch");
  const m = JSON.parse(bytes.toString("utf8"));
  if (!record(m) || m.schema !== "killstata_release" || m.version !== 1 || !["darwin", "linux"].includes(m.platform) || !["arm64", "x64"].includes(m.arch) || m.entrypoint !== "apps/gateway/src/main.js" || !record(m.bun) || m.bun.path !== "runtime/bun" || !semver(m.bun.version) || !record(m.codex) || m.codex.path !== ".cache/npm-codex/node_modules/.bin/codex" || typeof m.codex.version !== "string" || !/^\d+\.\d+\.\d+$/.test(m.codex.version) || m.codex.platformPackage !== `@openai/codex-${m.platform}-${m.arch}` || !record(m.python) || m.python.status !== "bootstrap_required" || m.python.requestedVersion !== "3.12" || m.python.requirements !== "engine/requirements.lock" || !sha(m.python.requirementsSha256) || !Array.isArray(m.files) || m.files.length === 0)
    throw new Error("Invalid release manifest metadata");
  const uv = m.python.provisioner;
  if (uv !== undefined && (!record(uv) || uv.kind !== "uv" || uv.path !== "runtime/uv" || uv.version !== UV_VERSION || uv.notice !== "licenses/uv-NOTICE.md" || typeof uv.target !== "string" || !Object.hasOwn(UV_TARGETS, uv.target) || UV_TARGETS[uv.target][0] !== m.platform || UV_TARGETS[uv.target][1] !== m.arch))
    throw new Error("Invalid uv provisioner metadata");
  const wrapperPath = ".cache/npm-codex/node_modules/@openai/codex/package.json";
  const nativePath = `.cache/npm-codex/node_modules/${m.codex.platformPackage}/package.json`;
  const metadataPaths = new Set(["codex.lock", wrapperPath, nativePath]);
  const checkedMetadata = new Map, listed = new Map, block = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  for (const f of m.files) {
    if (!record(f) || !relative(f.path) || f.path === manifestName || listed.has(f.path))
      throw new Error("Invalid release asset path");
    if (!Number.isSafeInteger(f.size) || f.size < 0 || !sha(f.sha256) || ![420, 493].includes(f.mode))
      throw new Error("Invalid release asset metadata");
    const full = path.join(root, f.path);
    regular(full);
    if (!realpathSync(full).startsWith(root + path.sep))
      throw new Error("Release asset path escapes directory");
    const keep = metadataPaths.has(f.path);
    if (keep && f.size > MAX_METADATA_BYTES)
      throw new Error(`Release metadata size limit exceeded: ${f.path}`);
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.size !== f.size || (before.mode & 511) !== f.mode)
        throw new Error(`Release asset hash/size/mode mismatch: ${f.path}`);
      const content = keep ? Buffer.alloc(f.size) : undefined, h = createHash("sha256");
      let size = 0;
      for (;; ) {
        const n = readSync(fd, block, 0, block.length, size);
        if (!n)
          break;
        if (size + n > f.size)
          throw new Error(`Release asset hash/size/mode mismatch: ${f.path}`);
        const chunk = block.subarray(0, n);
        h.update(chunk);
        content?.set(chunk, size);
        size += n;
      }
      const after = fstatSync(fd);
      if (size !== f.size || after.size !== f.size || h.digest("hex") !== f.sha256 || (after.mode & 511) !== f.mode)
        throw new Error(`Release asset hash/size/mode mismatch: ${f.path}`);
      if (content)
        checkedMetadata.set(f.path, content);
    } finally {
      closeSync(fd);
    }
    listed.set(f.path, f);
  }
  for (const f of filesIn(root)) {
    const rel = path.relative(root, f).split(path.sep).join("/");
    if (rel !== manifestName && !listed.has(rel))
      throw new Error(`Unexpected release asset: ${rel}`);
  }
  for (const rel of [m.entrypoint, m.bun.path, m.codex.path, m.python.requirements, "start.sh", "apps/gateway/hooks/delivery-gate.ts", "apps/web/dist/index.html", "engine/src/killstata_econometrics_engine/__init__.py", "codex.lock", wrapperPath, nativePath])
    if (!listed.has(rel))
      throw new Error(`Missing required release asset in manifest: ${rel}`);
  if (uv !== undefined) {
    if (listed.get(uv.path)?.mode !== 493 || listed.get(uv.notice)?.mode !== 420 || listed.get(uv.path).size === 0 || listed.get(uv.notice).size === 0)
      throw new Error("Missing or invalid uv provisioner assets");
  } else if (listed.has("runtime/uv") || listed.has("licenses/uv-NOTICE.md"))
    throw new Error("uv assets require provisioner metadata");
  if (listed.get(m.python.requirements).sha256 !== m.python.requirementsSha256)
    throw new Error("Python requirements hash disagrees with release asset");
  const locked = checkedMetadata.get("codex.lock").toString("utf8").match(/^runtime=npm:@openai\/codex@(\d+\.\d+\.\d+)$/m)?.[1];
  const pkg = JSON.parse(checkedMetadata.get(wrapperPath).toString("utf8"));
  const native = JSON.parse(checkedMetadata.get(nativePath).toString("utf8"));
  const nativeVersion = `${m.codex.version}-${m.platform}-${m.arch}`;
  if (locked !== m.codex.version || !record(pkg) || pkg.name !== "@openai/codex" || pkg.version !== locked || !record(pkg.optionalDependencies) || pkg.optionalDependencies[m.codex.platformPackage] !== `npm:@openai/codex@${nativeVersion}` || !record(native) || native.name !== "@openai/codex" || native.version !== nativeVersion || !Array.isArray(native.os) || native.os.length !== 1 || native.os[0] !== m.platform || !Array.isArray(native.cpu) || native.cpu.length !== 1 || native.cpu[0] !== m.arch)
    throw new Error("Codex manifest, lock and platform package metadata disagree");
  return m;
}

// .cache/launcher-integration-review-20261113/stream-review/driver.ts
var directory = process.argv[2];
var expected = process.argv[3];
var kind = process.argv[4];
var file = path2.join(directory, "payload.bin");
var identity = fs.statSync(file);
var read = fs.readSync;
var targetReads = 0;
var targetFd;
var changed = false;
fs.readSync = function(fd, ...args) {
  const stat = fs.fstatSync(fd), target = stat.ino === identity.ino && stat.dev === identity.dev;
  if (target) {
    targetFd = fd;
    targetReads++;
    if (targetReads === 2 && kind === "read-error")
      throw new Error("synthetic-read-error");
  }
  const n = Reflect.apply(read, this, [fd, ...args]);
  if (target && n > 0 && !changed) {
    changed = true;
    if (kind === "append")
      fs.appendFileSync(file, "x");
    if (kind === "truncate")
      fs.truncateSync(file, 65536);
    if (kind === "mode")
      fs.chmodSync(file, 384);
    if (kind === "unread-bytes") {
      const update = fs.openSync(file, "r+");
      try {
        fs.writeSync(update, Buffer.from([98]), 0, 1, 65536);
      } finally {
        fs.closeSync(update);
      }
    }
  }
  return n;
};
syncBuiltinESMExports();
var rejected = false;
var error;
try {
  await verifyRelease(directory, { expectedManifestSha256: expected });
} catch (e) {
  rejected = true;
  error = e.message;
} finally {
  fs.readSync = read;
  syncBuiltinESMExports();
}
var closed = false;
try {
  fs.fstatSync(targetFd);
} catch (e) {
  closed = e.code === "EBADF";
}
var passed = kind === "none" ? !rejected && closed && targetReads > 0 : rejected && closed && targetReads > 0;
console.log(JSON.stringify({ kind, passed, rejected, error, closed, targetReads }));
if (!passed)
  process.exitCode = 1;
