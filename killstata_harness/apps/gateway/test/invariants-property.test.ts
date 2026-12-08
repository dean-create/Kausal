// 基于 fast-check 的 Gateway 核心不变量属性测试（固定 seed 保证 CI 100% 可复现）。
// 覆盖：I5-ts（路径安全与多标签乐观锁并发）、I6（回合/交互/中断/重放/空闲回收状态机）、I7（零密钥与本机绝对路径泄露）。
import { afterAll, describe, expect, test } from "bun:test"
import fc from "fast-check"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  ConventionsRevisionConflict,
  readGlobalConventionsView,
  saveGlobalConventions,
} from "../src/conventions"
import { formatProviderHttpError, safeInputRelName } from "../src/http"
import { isPathInside, LocalFileError, resolveSafeSourceFile } from "../src/local-files"
import {
  deleteMcpServer,
  McpRegistryError,
  readMcpStore,
  upsertMcpServer,
} from "../src/mcp-registry"
import { redact } from "../src/redact"
import {
  listSkillsCatalog,
  SkillRegistryError,
  toggleSkill,
  upsertCustomSkill,
} from "../src/skills-registry"
import { WorkspaceWorker } from "../src/worker"
import { createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const SEED = 20261208
const NUM_RUNS = 150

const rootTmp = mkdtempSync(path.join(tmpdir(), "ks-invariants-prop-"))
const prevDataDir = process.env.KILLSTATA_DATA_DIR
process.env.KILLSTATA_DATA_DIR = path.join(rootTmp, "data")
mkdirSync(process.env.KILLSTATA_DATA_DIR, { recursive: true })

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevDataDir
  rmSync(rootTmp, { recursive: true, force: true })
})

describe("C2-ts I5-ts: 路径安全与乐观锁并发不变量", () => {
  test("任意路径穿越、编码穿越、NUL、UNC 与 Windows 盘符变体 100% 被拒绝", () => {
    const sourceDir = path.join(rootTmp, "src-root")
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(path.join(sourceDir, "safe.csv"), "a,b\n1,2\n")

    const segmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/)
    const traversalArb = fc.oneof(
      // POSIX / Windows 相对穿越
      fc.tuple(segmentArb, segmentArb).map(([a, b]) => `${a}/../../${b}`),
      fc.tuple(segmentArb, segmentArb).map(([a, b]) => `../${a}/${b}`),
      fc.tuple(segmentArb, segmentArb).map(([a, b]) => `..\\${a}\\${b}`),
      // URL 编码穿越
      segmentArb.map((s) => `%2e%2e/${s}`),
      segmentArb.map((s) => `%2E%2E%2F${s}`),
      segmentArb.map((s) => `%2e%2e\\${s}`),
      // NUL 字节注入
      fc.tuple(segmentArb, segmentArb).map(([a, b]) => `${a}\0${b}.csv`),
      // UNC 路径
      fc.tuple(segmentArb, segmentArb).map(([h, s]) => `\\\\${h}\\${s}\\data.csv`),
      // Windows 盘符与大小写变体
      fc.tuple(fc.constantFrom("C", "c", "D", "d"), segmentArb).map(([d, s]) => `${d}:\\Users\\${s}\\secret.csv`),
      fc.tuple(fc.constantFrom("C", "c", "D", "d"), segmentArb).map(([d, s]) => `${d}:/${s}/secret.csv`),
      // POSIX 绝对路径
      segmentArb.map((s) => `/etc/${s}`),
    )

    fc.assert(
      fc.property(traversalArb, (badPath) => {
        // 1. resolveSafeSourceFile 必须 100% 抛出 LocalFileError（或拒绝）
        let sourceRejected = false
        try {
          resolveSafeSourceFile(sourceDir, badPath)
        } catch (err) {
          sourceRejected = err instanceof LocalFileError || err instanceof Error
        }
        expect(sourceRejected).toBe(true)

        // 2. safeInputRelName 必须拒绝所有穿越、编码穿越、绝对路径、UNC、盘符与 NUL 字符
        let inputRejected = false
        try {
          safeInputRelName(badPath)
        } catch {
          inputRejected = true
        }
        expect(inputRejected).toBe(true)
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    )

    // Windows 盘符与大小写隔离检查（isPathInside win32 模式）
    fc.assert(
      fc.property(
        fc.constantFrom("C", "c"),
        fc.constantFrom("D", "d", "E"),
        segmentArb,
        (rootDrive, otherDrive, leaf) => {
          const root = `${rootDrive}:\\Workspace\\Data`
          const escapedSibling = `${rootDrive}:\\Workspace\\DataEvil\\${leaf}`
          const otherDrivePath = `${otherDrive}:\\Workspace\\Data\\${leaf}`
          const uncPath = `\\\\server\\share\\${leaf}`
          expect(isPathInside(escapedSibling, root, "win32")).toBe(false)
          expect(isPathInside(otherDrivePath, root, "win32")).toBe(false)
          expect(isPathInside(uncPath, root, "win32")).toBe(false)
          // 同盘符大小写变体子路径允许
          const caseChild = `${rootDrive === "C" ? "c" : "C"}:\\workspace\\data\\${leaf}`
          expect(isPathInside(caseChild, root, "win32")).toBe(true)
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED },
    )
  })

  test("任意交错的 expectedRevision 写序列绝不允许过期覆盖（必报 409）且磁盘 JSON 永不损坏", () => {
    const actionArb = fc.array(
      fc.record({
        target: fc.constantFrom<"mcp" | "skills" | "conventions">("mcp", "skills", "conventions"),
        mode: fc.constantFrom<"current" | "stale" | "omit">("current", "stale", "omit"),
        payload: fc.stringMatching(/^[a-z0-9_-]{2,12}$/),
        staleDelta: fc.integer({ min: 1, max: 5 }),
      }),
      { minLength: 5, maxLength: 20 },
    )

    let runIdx = 0
    fc.assert(
      fc.property(actionArb, (actions) => {
        const runDir = path.join(rootTmp, `occ-${runIdx++}`)
        const dataDir = path.join(runDir, "data")
        const skillsDir = path.join(runDir, "skills")
        const wsRoot = path.join(runDir, "ws")
        mkdirSync(path.join(skillsDir, "research-workflow"), { recursive: true })
        writeFileSync(path.join(skillsDir, "research-workflow", "SKILL.md"), "---\nname: research-workflow\ndescription: core\n---\n# Core\n")
        const ws: WorkspacePaths = {
          root: wsRoot,
          inputs: path.join(wsRoot, "inputs"),
          outputs: path.join(wsRoot, "outputs"),
          repro: path.join(wsRoot, "repro"),
          deliveries: path.join(wsRoot, "deliveries"),
          codexHome: path.join(wsRoot, "codex"),
          pydeps: path.join(wsRoot, "pydeps"),
        }
        mkdirSync(wsRoot, { recursive: true })

        const prev = process.env.KILLSTATA_DATA_DIR
        process.env.KILLSTATA_DATA_DIR = dataDir
        try {
          let mcpRev = 0
          let skillsRev = 0
          let convRev = 0

          for (const act of actions) {
            if (act.target === "mcp") {
              const expected = act.mode === "current"
                ? mcpRev
                : act.mode === "stale"
                  ? (mcpRev > 0 ? Math.max(0, mcpRev - act.staleDelta) : mcpRev + act.staleDelta)
                  : undefined
              if (act.mode === "stale") {
                let err: McpRegistryError | null = null
                try {
                  upsertMcpServer({ id: `s_${act.payload}`, name: act.payload, transport: "stdio", command: "node", expectedRevision: expected }, { dataDir })
                } catch (e) {
                  err = e as McpRegistryError
                }
                expect(err).toBeInstanceOf(McpRegistryError)
                expect(err?.status).toBe(409)
                expect(err?.code).toBe("revision_conflict")
                expect(err?.currentRevision).toBe(mcpRev)
                expect(readMcpStore({ dataDir }).revision).toBe(mcpRev)
              } else {
                upsertMcpServer({
                  id: `s_${act.payload}`,
                  name: act.payload,
                  transport: "stdio",
                  command: "node",
                  ...(expected !== undefined ? { expectedRevision: expected } : {}),
                }, { dataDir })
                mcpRev += 1
                expect(readMcpStore({ dataDir }).revision).toBe(mcpRev)
                // 磁盘 JSON 必须可解析且无残留 .tmp 文件
                const raw = JSON.parse(readFileSync(path.join(dataDir, "mcp-servers.json"), "utf8"))
                expect(raw.revision).toBe(mcpRev)
              }
            } else if (act.target === "skills") {
              const expected = act.mode === "current"
                ? skillsRev
                : act.mode === "stale"
                  ? (skillsRev > 0 ? Math.max(0, skillsRev - act.staleDelta) : skillsRev + act.staleDelta)
                  : undefined
              if (act.mode === "stale") {
                let err: SkillRegistryError | null = null
                try {
                  toggleSkill("research-workflow", { enabled: true, scope: "global", expectedRevision: expected }, ws, { dataDir, skillsDir })
                } catch (e) {
                  err = e as SkillRegistryError
                }
                expect(err).toBeInstanceOf(SkillRegistryError)
                expect(err?.status).toBe(409)
                expect(err?.code).toBe("revision_conflict")
                expect(err?.currentRevision).toBe(skillsRev)
                expect(listSkillsCatalog("ws1", ws, { dataDir, skillsDir }).revision).toBe(skillsRev)
              } else {
                if (act.payload.length % 2 === 0) {
                  toggleSkill("research-workflow", { enabled: skillsRev % 2 === 0, scope: "global", ...(expected !== undefined ? { expectedRevision: expected } : {}) }, ws, { dataDir, skillsDir })
                } else {
                  upsertCustomSkill({ name: `k-${act.payload}`, description: "d", body: `# ${act.payload}`, scope: "global", ...(expected !== undefined ? { expectedRevision: expected } : {}) }, ws, { dataDir, skillsDir })
                }
                skillsRev += 1
                expect(listSkillsCatalog("ws1", ws, { dataDir, skillsDir }).revision).toBe(skillsRev)
                const raw = JSON.parse(readFileSync(path.join(dataDir, "skills-config.json"), "utf8"))
                expect(raw.revision).toBe(skillsRev)
              }
            } else {
              const expected = act.mode === "current"
                ? convRev
                : act.mode === "stale"
                  ? (convRev > 0 ? Math.max(0, convRev - act.staleDelta) : convRev + act.staleDelta)
                  : undefined
              if (act.mode === "stale") {
                let err: ConventionsRevisionConflict | null = null
                try {
                  saveGlobalConventions(`conv-${act.payload}`, { expectedRevision: expected })
                } catch (e) {
                  err = e as ConventionsRevisionConflict
                }
                expect(err).toBeInstanceOf(ConventionsRevisionConflict)
                expect(err?.status).toBe(409)
                expect(err?.code).toBe("revision_conflict")
                expect(err?.currentRevision).toBe(convRev)
                expect(readGlobalConventionsView().revision).toBe(convRev)
              } else {
                const res = saveGlobalConventions(`conv-${act.payload}`, expected !== undefined ? { expectedRevision: expected } : undefined)
                convRev += 1
                expect(res.revision).toBe(convRev)
                expect(readGlobalConventionsView().revision).toBe(convRev)
              }
            }
          }

          // 删除并验证零残留 .tmp 文件
          if (existsSync(dataDir)) {
            expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([])
          }
          // 额外验证 deleteMcpServer 的乐观锁
          const currentMcp = readMcpStore({ dataDir })
          const firstId = Object.keys(currentMcp.servers)[0]
          if (firstId) {
            expect(() => deleteMcpServer(firstId, { dataDir, expectedRevision: currentMcp.revision + 1 })).toThrow(McpRegistryError)
            deleteMcpServer(firstId, { dataDir, expectedRevision: currentMcp.revision })
            expect(readMcpStore({ dataDir }).revision).toBe(currentMcp.revision + 1)
          }
        } finally {
          if (prev === undefined) delete process.env.KILLSTATA_DATA_DIR
          else process.env.KILLSTATA_DATA_DIR = prev
          rmSync(runDir, { recursive: true, force: true })
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    )
  })
})

describe("C2-ts I6: 回合/交互/中断/重放/空闲回收状态机不变量", () => {
  test("随机状态机动作序列满足：停止回合零残留交互、重复回复拒收、重放 seq 严格递增无重复、活跃/待答/监听时不误回收", async () => {
    const ws = createWorkspace("i6-state-machine")
    const wsPath = workspacePaths(ws.id)

    type Action =
      | { kind: "start_turn"; threadIdx: number }
      | { kind: "open_interaction"; threadIdx: number }
      | { kind: "reply_interaction"; pickIdx: number }
      | { kind: "duplicate_reply" }
      | { kind: "interrupt_turn"; threadIdx: number }
      | { kind: "complete_turn"; threadIdx: number }
      | { kind: "subscribe" }
      | { kind: "unsubscribe" }
      | { kind: "emit_burst"; count: number }
      | { kind: "replay"; offsetBack: number }

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({ kind: fc.constant("start_turn" as const), threadIdx: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ kind: fc.constant("open_interaction" as const), threadIdx: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ kind: fc.constant("reply_interaction" as const), pickIdx: fc.integer({ min: 0, max: 5 }) }),
      fc.record({ kind: fc.constant("duplicate_reply" as const) }),
      fc.record({ kind: fc.constant("interrupt_turn" as const), threadIdx: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ kind: fc.constant("complete_turn" as const), threadIdx: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ kind: fc.constant("subscribe" as const) }),
      fc.record({ kind: fc.constant("unsubscribe" as const) }),
      fc.record({ kind: fc.constant("emit_burst" as const), count: fc.integer({ min: 1, max: 25 }) }),
      fc.record({ kind: fc.constant("replay" as const), offsetBack: fc.integer({ min: 0, max: 40 }) }),
    )

    try {
      await fc.assert(
        fc.asyncProperty(fc.array(actionArb, { minLength: 10, maxLength: 35 }), async (actions) => {
          const worker = new WorkspaceWorker(ws.id, { url: "http://127.0.0.1:19999/v1", token: "test-tok" })
          const fakeRpc = {
            serverVersion: "test",
            async request() { return {} },
            respond() {},
          }
          ;(worker as any).rpc = fakeRpc
          ;(worker as any).paths = wsPath

          const threads = ["t0", "t1", "t2"]
          let turnCounter = 0
          let interactionCounter = 0
          const resolvedIds: string[] = []
          const unsubs: Array<() => void> = []

          const assertIdleReaperInvariant = () => {
            const busy = worker.hasActive() || worker.pendingInteractions().length > 0 || unsubs.length > 0
            const farFuture = Date.now() + 60 * 60 * 1000
            if (busy) {
              expect(worker.isIdleForReap(farFuture, 1_000)).toBe(false)
            } else {
              expect(worker.isIdleForReap(farFuture, 1_000)).toBe(true)
            }
          }

          for (const act of actions) {
            if (act.kind === "start_turn") {
              const tid = threads[act.threadIdx]!
              if (!(worker as any).active.has(tid)) {
                const turnId = `turn-${++turnCounter}`
                ;(worker as any).active.set(tid, turnId)
                ;(worker as any).emit({ type: "turn.started", threadId: tid, turnId })
              }
            } else if (act.kind === "open_interaction") {
              const tid = threads[act.threadIdx]!
              const turnId = (worker as any).active.get(tid) as string | undefined
              if (turnId) {
                const id = `int-${++interactionCounter}`
                const ac = new AbortController()
                const interaction = {
                  id,
                  kind: "approval" as const,
                  threadId: tid,
                  turnId,
                  title: "审批",
                  summary: "确认操作",
                  createdAt: Date.now(),
                }
                ;(worker as any).pending.set(id, {
                  rpcId: interactionCounter,
                  rpc: fakeRpc,
                  method: "item/commandExecution/requestApproval",
                  interaction,
                  source: { turnId, tool: "exec" },
                  abortController: ac,
                  isCurrent: () => (worker as any).active.get(tid) === turnId,
                })
                ;(worker as any).emit({ type: "interaction.requested", interaction })
              }
            } else if (act.kind === "reply_interaction") {
              const open = worker.pendingInteractions()
              if (open.length > 0) {
                const target = open[act.pickIdx % open.length]!
                worker.reply(target.id, { kind: "decision", approve: true })
                resolvedIds.push(target.id)
                // 回复后该交互必须立即消失
                expect(worker.pendingInteractions().some((i) => i.id === target.id)).toBe(false)
              }
            } else if (act.kind === "duplicate_reply") {
              const prevId = resolvedIds[resolvedIds.length - 1]
              if (prevId) {
                expect(() => worker.reply(prevId, { kind: "decision", approve: true })).toThrow()
              }
            } else if (act.kind === "interrupt_turn") {
              const tid = threads[act.threadIdx]!
              const turnId = (worker as any).active.get(tid) as string | undefined
              if (turnId) {
                await worker.interrupt(tid, turnId)
                ;(worker as any).active.delete(tid)
                ;(worker as any).emit({ type: "turn.completed", threadId: tid, turnId, status: "interrupted" })
                // 停止的回合绝不能残留任何待处理交互
                const leaked = worker.pendingInteractions().filter((i) => i.threadId === tid && i.turnId === turnId)
                expect(leaked).toEqual([])
              }
            } else if (act.kind === "complete_turn") {
              const tid = threads[act.threadIdx]!
              const turnId = (worker as any).active.get(tid) as string | undefined
              if (turnId) {
                // 清理该回合关联的挂起交互再结束回合
                for (const p of worker.pendingInteractions()) {
                  if (p.threadId === tid && p.turnId === turnId) {
                    ;(worker as any).pending.delete(p.id)
                    resolvedIds.push(p.id)
                  }
                }
                ;(worker as any).active.delete(tid)
                ;(worker as any).emit({ type: "turn.completed", threadId: tid, turnId, status: "completed" })
              }
            } else if (act.kind === "subscribe") {
              unsubs.push(worker.subscribe(() => {}))
            } else if (act.kind === "unsubscribe") {
              const fn = unsubs.pop()
              if (fn) fn()
            } else if (act.kind === "emit_burst") {
              for (let i = 0; i < act.count; i++) {
                ;(worker as any).emit({ type: "files.changed" })
              }
            } else if (act.kind === "replay") {
              const curSeq = (worker as any).seq as number
              const after = Math.max(0, curSeq - act.offsetBack)
              const replayed = worker.replay(`${worker.bootId}:${after}`)
              if (replayed !== undefined) {
                const seen = new Set<number>()
                let prevSeq = after
                for (const ev of replayed) {
                  expect(ev.seq).toBeGreaterThan(prevSeq)
                  expect(seen.has(ev.seq)).toBe(false)
                  seen.add(ev.seq)
                  prevSeq = ev.seq
                }
              }
            }

            assertIdleReaperInvariant()
          }

          // 清理全部监听器后，确保无活跃/待答时可正常被空闲回收器识别
          while (unsubs.length > 0) unsubs.pop()!()
          for (const [tid, turnId] of [...(worker as any).active.entries()]) {
            await worker.interrupt(tid, turnId)
            ;(worker as any).active.delete(tid)
          }
          expect(worker.pendingInteractions()).toEqual([])
          expect(worker.isIdleForReap(Date.now() + 60 * 60 * 1000, 1_000)).toBe(true)
        }),
        { numRuns: NUM_RUNS, seed: SEED },
      )
    } finally {
      rmSync(wsPath.root, { recursive: true, force: true })
    }
  })
})

describe("C2-ts I7: 零密钥与本机绝对路径泄露不变量", () => {
  test("任意 sk-/gsk_/Bearer/?token= 与 OS 绝对路径经 redact 与 formatProviderHttpError 处理后 0 泄露", () => {
    const tokenBodyArb = fc.stringMatching(/^[A-Za-z0-9_-]{14,32}$/)
    const pathSegArb = fc.stringMatching(/^[A-Za-z0-9._-]{2,12}$/)

    const skArb = tokenBodyArb.map((t) => `sk-${t}`)
    const gskArb = tokenBodyArb.map((t) => `gsk_${t}`)
    const bearerTokenArb = tokenBodyArb
    const queryTokenArb = tokenBodyArb
    const osPathArb = fc.oneof(
      fc.tuple(pathSegArb, pathSegArb).map(([u, f]) => `/Users/${u}/secrets/${f}.json`),
      fc.tuple(pathSegArb, pathSegArb).map(([u, f]) => `/home/${u}/private/${f}.env`),
      fc.tuple(pathSegArb, pathSegArb).map(([u, f]) => `C:\\Users\\${u}\\AppData\\${f}.key`),
    )
    const statusArb = fc.constantFrom(400, 401, 402, 403, 404, 422, 429, 500, 502)

    fc.assert(
      fc.property(
        skArb,
        gskArb,
        bearerTokenArb,
        queryTokenArb,
        osPathArb,
        statusArb,
        (sk, gsk, bearerTok, qTok, absPath, status) => {
          const raw = `Upstream failed at ${absPath} with ${sk}, ${gsk}, Bearer ${bearerTok}, url=http://127.0.0.1:3090/?token=${qTok}`
          const redacted = redact(raw)
          expect(redacted).not.toContain(sk)
          expect(redacted).not.toContain(gsk)
          expect(redacted).not.toContain(bearerTok)
          expect(redacted).not.toContain(qTok)
          expect(redacted).not.toContain(absPath)

          const formattedPlain = formatProviderHttpError(status, raw)
          expect(formattedPlain).not.toContain(sk)
          expect(formattedPlain).not.toContain(gsk)
          expect(formattedPlain).not.toContain(bearerTok)
          expect(formattedPlain).not.toContain(qTok)
          expect(formattedPlain).not.toContain(absPath)

          const formattedJson = formatProviderHttpError(status, JSON.stringify({ error: { message: raw } }))
          expect(formattedJson).not.toContain(sk)
          expect(formattedJson).not.toContain(gsk)
          expect(formattedJson).not.toContain(bearerTok)
          expect(formattedJson).not.toContain(qTok)
          expect(formattedJson).not.toContain(absPath)
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED },
    )
  })
})
