// S01b1：只安装本地已核资产；Python准备、服务启动和激活在后续步骤执行。
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { verifyRelease, type ReleaseManifest } from "../../../scripts/release-manifest"
import { makeWritableBeforeRemove } from "./archive"

export type InstallOptions = { installRoot: string; dataRoot: string; expectedManifestSha256: string }
export type InstalledRelease = { id: string; directory: string; status: "assets_installed"; manifest: ReleaseManifest }
const manifestFile = "release-manifest.json"
const markerFile = ".killstata-install.json"
const within = (file: string, root: string) => {
  const fold = process.platform === "darwin" || process.platform === "win32"
  const name = fold ? file.toLowerCase() : file, base = fold ? root.toLowerCase() : root
  return name === base || name.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** 安装根的已有祖先必须是普通目录，避免写入被符号链接转向的研究目录。 */
export function safeTarget(file: string) {
  let current = path.resolve(file)
  for (;;) {
    if (existsSync(current)) {
      const st = lstatSync(current)
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Unsafe install directory or symbolic link")
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return path.resolve(file)
}

function canonical(file: string): string {
  const absolute = path.resolve(file)
  let st: ReturnType<typeof lstatSync> | undefined
  try { st = lstatSync(absolute) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
  if (st) {
    if (!statSync(absolute).isDirectory()) throw new Error("Invalid data or install directory")
    return realpathSync(absolute)
  }
  const parent = path.dirname(absolute)
  if (parent === absolute) return absolute
  return path.join(canonical(parent), path.basename(absolute))
}

function prepareOwnedRoot(root: string) {
  const marker = path.join(root, markerFile)
  if (existsSync(root) && !existsSync(marker) && readdirSync(root).length) throw new Error("Install root must be empty or owned by Kausal")
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (!existsSync(marker)) {
    try { writeFileSync(marker, JSON.stringify({ schema: "killstata_install_root", version: 1 }) + "\n", { flag: "wx", mode: 0o600 }) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e }
  }
  if (lstatSync(marker).isSymbolicLink() || !lstatSync(marker).isFile()) throw new Error("Invalid install root ownership marker")
  const value = JSON.parse(readFileSync(marker, "utf8"))
  if (value.schema !== "killstata_install_root" || value.version !== 1) throw new Error("Install root is not owned by Kausal")
}

async function verifyKnown(dir: string, expected: string) {
  return verifyRelease(dir, { expectedManifestSha256: expected })
}

function installRootPath(options: Pick<InstallOptions, "installRoot" | "dataRoot">) {
  const root = canonical(safeTarget(options.installRoot)), data = canonical(options.dataRoot)
  if (within(data, root) || within(root, path.join(data, "workspaces"))) throw new Error("Install root cannot occupy research data or workspace directories")
  return root
}

export function prepareInstallRoot(options: Pick<InstallOptions, "installRoot" | "dataRoot">) {
  const root = installRootPath(options)
  prepareOwnedRoot(root)
  return root
}

export async function installLocalRelease(source: string, options: InstallOptions): Promise<InstalledRelease> {
  const expected = options.expectedManifestSha256
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("A trusted SHA-256 manifest digest is required")
  const root = installRootPath(options)
  const src = realpathSync(source)
  const manifestBytes = readFileSync(path.join(src, manifestFile))
  if (digest(manifestBytes) !== expected) throw new Error("Manifest digest mismatch")
  const manifest = await verifyKnown(src, expected)
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error("Release platform does not match this machine")
  prepareInstallRoot(options)
  const versions = safeTarget(path.join(root, "versions")); mkdirSync(versions, { recursive: true, mode: 0o700 })
  const destination = path.join(versions, expected)
  if (existsSync(destination)) {
    safeTarget(destination)
    return { id: expected, directory: destination, status: "assets_installed", manifest: await verifyKnown(destination, expected) }
  }
  const staging = mkdtempSync(path.join(root, ".pending-"))
  try {
    for (const asset of manifest.files) {
      const target = path.join(staging, asset.path)
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
      copyFileSync(path.join(src, asset.path), target)
      if (process.platform !== "win32") chmodSync(target, asset.mode)
    }
    writeFileSync(path.join(staging, manifestFile), manifestBytes, { flag: "wx", mode: 0o644 })
    const verified = await verifyKnown(staging, expected)
    try { renameSync(staging, destination) }
    catch (e) {
      if (!["EEXIST", "ENOTEMPTY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e
      await verifyKnown(destination, expected)
    }
    return { id: expected, directory: destination, status: "assets_installed", manifest: verified }
  } finally { makeWritableBeforeRemove(staging); rmSync(staging, { recursive: true, force: true }) }
}
