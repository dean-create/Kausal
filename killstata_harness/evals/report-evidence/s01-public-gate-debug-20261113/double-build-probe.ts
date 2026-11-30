import { mkdtempSync, readFileSync, realpathSync, statSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
const root = path.resolve(import.meta.dir, "../../.."), base = mkdtempSync(path.join(root, ".cache/fflate-double-build-"))
const file = realpathSync(path.join(root, "packages/launcher/node_modules/fflate/esm/index.mjs")), mode = process.argv[2]
await import(pathToFileURL(file).href)
const entry = path.join(base, "entry.ts"), output = path.join(base, "entry.mjs")
const specifier = mode === "bare" ? "fflate" : file
if (mode === "bare") symlinkSync(path.join(root, "packages/launcher/node_modules"), path.join(base, "node_modules"))
writeFileSync(entry, `import {Zip} from ${JSON.stringify(specifier)};console.log(typeof Zip)`)
const first = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", packages: "bundle" })
console.log(JSON.stringify({ phase: "first", success: first.success, logs: first.logs.map(String) }))
if (mode !== "double") writeFileSync(output, new Uint8Array(await first.outputs[0]!.arrayBuffer()))
if (mode === "spawn" || mode === "remove" || mode === "second") {
  const child = Bun.spawnSync([Bun.which("node")!, output], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
  console.log(JSON.stringify({ phase: "child", code: child.exitCode, out: child.stdout.toString(), error: child.stderr.toString() }))
}
console.log(JSON.stringify({ mode, bytes: statSync(file).size, inode: statSync(file).ino }))
const later = mkdtempSync(path.join(root, ".cache/fflate-after-build-")), secondEntry = path.join(later, "entry.ts")
if (mode === "bare") symlinkSync(path.join(root, "packages/launcher/node_modules"), path.join(later, "node_modules"))
writeFileSync(secondEntry, `import {ZipPassThrough} from ${JSON.stringify(specifier)};console.log(typeof ZipPassThrough)`)
if (mode === "remove") rmSync(base, { recursive: true, force: true })
const second = await Bun.build({ entrypoints: [mode === "remove" || mode === "second" || mode === "bare" ? secondEntry : entry], target: "node", format: "esm", packages: "bundle" })
console.log(JSON.stringify({ phase: "second", success: second.success, logs: second.logs.map(String), outputs: second.outputs.length }))
if (!first.success || !second.success) process.exitCode = 1
