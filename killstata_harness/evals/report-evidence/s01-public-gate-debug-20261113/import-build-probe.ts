import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
const root = path.resolve(import.meta.dir, "../../.."), base = mkdtempSync(path.join(root, ".cache/fflate-import-build-"))
const file = realpathSync(path.join(root, "packages/launcher/node_modules/fflate/esm/index.mjs")), mode = process.argv[2]
if (mode === "import") await import(pathToFileURL(file).href)
const entry = path.join(base, "entry.ts"); writeFileSync(entry, `import {Zip} from ${JSON.stringify(file)};console.log(Zip)`)
console.log(JSON.stringify({ mode, file, bytes: readFileSync(file).length, stat: statSync(file).size }))
const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm", packages: "bundle" })
console.log(JSON.stringify({ success: built.success, logs: built.logs.map(String), outputs: built.outputs.length }))
if (!built.success) process.exitCode = 1
