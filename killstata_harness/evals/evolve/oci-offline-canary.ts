// 仅可信开发调用。两个固定探针证明边界，本模块不接受候选程序。
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

type Mode = "boundary" | "cpu"
type Captured = { status: number | null; exitCode: number | null; oomKilled: boolean | null; cleanup: boolean; stdout: string; error: boolean }
const IMAGE = /^sha256:[0-9a-f]{64}$/, ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/, CID = /^[0-9a-f]{64}$/
const LABEL = "org.killstata.s12.job", CHECKS = ["environment", "cgroupBounds", "noPrivileges", "networkOnlyLoopback", "rootReadOnly", "sourceMasked", "processLimit", "fileLimit", "forkBlocked", "spawnBlocked", "scientificPositive"] as const
const prefix = "/opt/killstata/runtime/venv/bin/python"
const driverName = (mode: Mode) => mode === "boundary" ? "oci_offline_boundary.py" : "offline_resource_canary.py"
const fixedEnv = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/work", "TMPDIR=/tmp", "LANG=C.UTF-8", "OPENBLAS_NUM_THREADS=1", "OMP_NUM_THREADS=1", "MKL_NUM_THREADS=1", "NUMEXPR_NUM_THREADS=1"]
function driver(mode: Mode) {
  const raw = readFileSync(path.join(import.meta.dir, driverName(mode)))
  if (raw.length === 0 || raw.length > 64 * 1024 || raw.includes(0)) throw new Error("oci_driver_invalid")
  return { text: new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(raw), sha256: createHash("sha256").update(raw).digest("hex") }
}

function createArgs(context: string, image: string, job: string, mode: Mode, program: string) {
  if (!NAME.test(context) || !IMAGE.test(image) || !ID.test(job) || mode !== "boundary" && mode !== "cpu") throw new Error("oci_scope_invalid")
  return ["--context", context, "create", "--pull=never", `--name=ks-s12-${job}`, `--label=${LABEL}=${job}`,
    "--network=none", "--ipc=private", "--cgroupns=private", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--no-healthcheck", "--log-driver=none",
    "--user=1000:1000", "--cpus=1", "--memory=768m", "--memory-swap=768m", "--pids-limit=16", "--shm-size=8m", "--stop-timeout=2",
    "--tmpfs=/app:ro,noexec,nosuid,nodev,mode=0555,size=64k", "--tmpfs=/work:rw,noexec,nosuid,nodev,mode=0700,uid=1000,gid=1000,size=8m", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,mode=1777,size=8m",
    "--workdir=/work", "--entrypoint=/usr/bin/env", image, "-i", ...fixedEnv, prefix, "-I", "-B", "-c", program, ...(mode === "cpu" ? ["cpu"] : [])]
}

export function ociCreateArgs(context: string, image: string, job: string, mode: Mode) {
  return createArgs(context, image, job, mode, driver(mode).text)
}

function docker(args: string[], timeout = 6000) {
  return spawnSync("docker", args, { env: { PATH: process.env.PATH, HOME: homedir(), LC_ALL: "C" }, timeout, maxBuffer: 64 * 1024, killSignal: "SIGKILL", encoding: "utf8" })
}
const checked = (result: ReturnType<typeof docker>) => !result.error && result.status === 0
function trustedDocker(context: string, image: string) {
  if (!NAME.test(context) || !IMAGE.test(image)) return false
  const location = docker(["--context", context, "context", "inspect", "--format={{.Endpoints.docker.Host}}", context])
  if (!checked(location) || !/^unix:\/\/\/[^\r\n]+$/.test(location.stdout.trim())) return false
  const selected = docker(["--context", context, "image", "inspect", '--format={{.Id}} {{.Os}} {{json (index .Config "Volumes")}}', image])
  return checked(selected) && selected.stdout.trim() === `${image} linux null`
}

function runFixed(context: string, image: string, mode: Mode, program: string): Captured {
  const job = randomUUID(), args = createArgs(context, image, job, mode, program), base = ["--context", context, "container"]
  const created = docker(args), id = created.stdout?.trim() ?? ""
  const outcome: Captured = { status: null, exitCode: null, oomKilled: null, cleanup: false, stdout: "", error: true }
  if (!checked(created) || !CID.test(id)) return outcome
  const inspect = () => docker([...base, "inspect", `--format={{.Id}} {{index .Config.Labels "${LABEL}"}} {{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}`, id])
  const owned = (snapshot: ReturnType<typeof inspect>) => {
    const fields = snapshot.stdout?.trim().split(" ") ?? []
    return checked(snapshot) && fields.length === 5 && fields[0] === id && fields[1] === job ? fields : null
  }
  try {
    const ready = owned(inspect())
    if (ready?.[2] !== "created") return outcome
    const launched = docker([...base, "start", "--attach", id], 9000)
    outcome.status = launched.status; outcome.stdout = launched.stdout ?? ""; outcome.error = !!launched.error
    const state = owned(inspect())
    if (state?.[2] === "exited" && /^\d+$/.test(state[3]!) && /^(true|false)$/.test(state[4]!)) {
      outcome.exitCode = Number(state[3]); outcome.oomKilled = state[4] === "true"
    }
    return outcome
  } finally {
    if (owned(inspect())) {
      const removed = docker([...base, "rm", "--force", id])
      outcome.cleanup = checked(removed) && removed.stdout.trim() === id
    }
  }
}

export function observeOciCpu(run: Captured) {
  if (run.status !== 137 || run.exitCode !== 137 || run.error || run.oomKilled !== false || !run.cleanup) return false
  try {
    const data = run.stdout.trim().split("\n").map(line => JSON.parse(line))
    if (data.length !== 2 || !data.every(m => m?.schema === "killstata_offline_resource_canary" && m.version === 1 && m.mode === "cpu" && m.soft === 1 && m.hard === 2
      && m.attempted === true && m.childCreated === false && m.childWaited === false && m.childExitCode === null && m.bytes === null && m.result === null)) return false
    const [armed, soft] = data
    return armed.event === "armed" && armed.reason === "limit_armed" && armed.cpuSeconds === null && soft.event === "soft" && soft.reason === "soft_signal"
      && typeof soft.cpuSeconds === "number" && Number.isFinite(soft.cpuSeconds) && soft.cpuSeconds > 0 && soft.cpuSeconds <= 2
  } catch { return false }
}

function boundary(run: Captured) {
  if (run.status !== 0 || run.exitCode !== 0 || run.error || run.oomKilled !== false || !run.cleanup) return null
  try {
    const value = JSON.parse(run.stdout)
    if (value?.schema === "killstata_oci_offline_boundary" && value.version === 1 && Object.keys(value).length === CHECKS.length + 2
      && CHECKS.every(k => typeof value[k] === "boolean")) return Object.fromEntries(CHECKS.map(k => [k, value[k]]))
  } catch { /* fixed report unavailable */ }
  return null
}

export function runOciOfflineCanary(context: string, image: string) {
  const phases: { mode: Mode; exitCode: number | null; oomKilled: boolean | null; cleanup: boolean; transportError: boolean }[] = []
  const frozen = { boundary: driver("boundary"), cpu: driver("cpu") }
  const output = { schema: "killstata_oci_offline_canary", version: 1, image, authority: "none", driverPins: { boundary: frozen.boundary.sha256, cpu: frozen.cpu.sha256 },
    outcome: "unavailable", phases, checks: null as ReturnType<typeof boundary>, cpuHardLimit: null as boolean | null }
  if (!trustedDocker(context, image)) return output
  const run = (mode: Mode) => {
    const result = runFixed(context, image, mode, frozen[mode].text)
    phases.push({ mode, exitCode: result.exitCode, oomKilled: result.oomKilled, cleanup: result.cleanup, transportError: result.error })
    return result
  }
  output.checks = boundary(run("boundary"))
  if (output.checks && Object.values(output.checks).every(value => value === true)) {
    output.cpuHardLimit = observeOciCpu(run("cpu")) ? true : null
    if (output.cpuHardLimit && driver("boundary").sha256 === output.driverPins.boundary && driver("cpu").sha256 === output.driverPins.cpu) output.outcome = "observed"
  }
  return output
}

if (import.meta.main) {
  const [context, image, extra] = process.argv.slice(2)
  if (!context || !image || extra !== undefined) process.exitCode = 2
  else {
    const report = runOciOfflineCanary(context, image)
    console.log(JSON.stringify(report, null, 2))
    if (report.outcome !== "observed") process.exitCode = 1
  }
}
