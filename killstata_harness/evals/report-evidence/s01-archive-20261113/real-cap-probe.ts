import { packReleaseArchive } from "../../../packages/launcher/src/archive"
import { readFileSync } from "node:fs"
import path from "node:path"
const root=path.resolve(import.meta.dir,"../../..")
const artifact=JSON.parse(readFileSync(path.join(root,"evals/report-evidence/s01-release-layout-20261113/uv-artifact.json"),"utf8"))
try { console.log(await packReleaseArchive(path.join(root,artifact.directory),path.join(root,".cache/archive-real-cap-probe.zip"),{expectedManifestSha256:artifact.manifestSha256})) }
catch(e) { console.error((e as Error).message);process.exit(1) }
