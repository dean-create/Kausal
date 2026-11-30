// 仅开发构建需要Bun；生成的npm本地包只运行Node，不读取用户.env。
import { chmodSync, copyFileSync, mkdirSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, ".."), dest = path.join(root, "packages/launcher/dist")
mkdirSync(dest, { recursive: true })
const result = await Bun.build({ entrypoints: [path.join(root, "packages/launcher/src/cli.ts")], target: "node", format: "esm", packages: "bundle", minify: false, sourcemap: "none" })
if (!result.success || result.outputs.length !== 1) throw new Error(`Launcher build failed: ${result.logs.join("\n")}`)
const file = path.join(dest, "cli.mjs")
await Bun.write(file, "#!/usr/bin/env node\n" + await result.outputs[0]!.text()); chmodSync(file, 0o755)
copyFileSync(path.join(root, "../LICENSE"), path.join(root, "packages/launcher/LICENSE"))
copyFileSync(path.join(root, "packages/launcher/node_modules/fflate/LICENSE"), path.join(dest, "fflate-LICENSE"))
console.log("已构建独立Node启动器：packages/launcher/dist/cli.mjs")
