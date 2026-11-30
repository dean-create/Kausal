// 仅供可信本地runner使用；批准引用不是密码学授权，真实factory后续固定owner位置。
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, unlinkSync, writeSync, chmodSync } from "node:fs"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { parseReportedUsage, type ReportedUsage } from "../../packages/model-adapter/src/usage"

export class BudgetError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = "BudgetError" } }
export type BatchGrant = { batchId: string; manifestSha256: string; approvalRef: string; model: string; endpointId: string; maxRequests: number; maxInputBytes: number; maxOutputTokens: number; reservationTokens: number }
export type BudgetRequest = { requestId: string; batchId: string; experimentId: string; role: string; model: string; endpointId: string; inputBytes: number; maxOutputTokens: number }
export type Reservation = BudgetRequest & { reservationTokens: number; seq: number }
export type SettlementInput = { outcome: "completed" | "incomplete" | "unknown"; rawUsage?: unknown; reason?: string }
export type Settlement = { outcome: "completed" | "incomplete" | "unknown"; usage: ReportedUsage | null; reason?: string; seq: number }
export type Http402ContinuationAuthorization = { authorizationRef: string; requestIds: string[]; batches: BatchGrant[] }
export type Http402ContinuationSnapshot = Http402ContinuationAuthorization & { acknowledgedRequestIds: string[]; blockedBatchIds: string[] }
export type Http402UnknownSnapshot = Reservation & { status: "unknown"; settlement: Settlement }
export type Http402ReadmissionAuthorization = { authorizationRef: string; ownerId: string; expectedSeq: number; unknownRequests: Http402UnknownSnapshot[]; batch: BatchGrant }
export type HttpErrorReadmissionAuthorization = Http402ReadmissionAuthorization
export type BudgetSnapshot = { ownerId: string; limit: number | null; seq: number; knownSpent: number; outstandingReservation: number; availableTokens: number | null; blocked: boolean; blockedReasons: string[]; requestCount: number; batches: (BatchGrant & { usedRequests: number })[]; requests: (Reservation & { status: "pending" | Settlement["outcome"]; settlement?: Settlement })[]; http402Continuation?: Http402ContinuationSnapshot; http402Readmissions?: Http402ReadmissionAuthorization[]; httpErrorReadmissions?: HttpErrorReadmissionAuthorization[] }
type Tracked = { reservation: Reservation; settlement?: Settlement }
type Row = Record<string, any>
const SCHEMA = "killstata_experiment_budget"
const obj = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v)
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const positive = (v: unknown): v is number => uint(v) && v > 0
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
const label = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 512 && !/[\x00-\x1f\x7f]/.test(v)
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const keys = (v: Row, expected: string[]) => equal(Object.keys(v).sort(), [...expected].sort())
function fail(code: string, message: string): never { throw new BudgetError(code, message) }
const safeReason = (v: unknown, fallback: string) => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(v) ? v : fallback
const stamp = (fd: number) => { const s = fstatSync(fd, { bigint: true }); return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") }
function rootPath(directory: string) {
  const root = path.resolve(directory), s = lstatSync(root)
  if (!s.isDirectory() || s.isSymbolicLink()) fail("UNSAFE_PATH", "Budget control directory must be a regular directory")
  return root
}
function readSmall(file: string) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) fail("CORRUPT_LOCK", "Budget lock is invalid; preserved for inspection")
  return readFileSync(file)
}
function writeAll(fd: number, bytes: Buffer) { let offset = 0; while (offset < bytes.length) { const n = writeSync(fd, bytes, offset, bytes.length - offset); if (n <= 0) throw Error("short write"); offset += n } fsyncSync(fd) }
function claim(file: string, ownerId: string) {
  let fd: number
  try { fd = openSync(file, "wx", 0o600) } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") fail("LOCKED", "Budget writer or opening guard is active; preserved for inspection"); throw e }
  const bytes = Buffer.from(JSON.stringify({ schema: "killstata_budget_lock", version: 1, ownerId, pid: process.pid, nonce: randomBytes(16).toString("hex") }) + "\n")
  try { writeAll(fd, bytes) } catch (e) { closeSync(fd); try { unlinkSync(file) } catch {} throw e }
  closeSync(fd)
  return { bytes, release() { if (readSmall(file).equals(bytes)) unlinkSync(file); else fail("CORRUPT_LOCK", "Budget lock changed; refusing removal") } }
}
function normalizeGrant(v: unknown): BatchGrant {
  if (!obj(v) || !id(v.batchId) || typeof v.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(v.manifestSha256) || !label(v.approvalRef) || !label(v.model) || !id(v.endpointId) ||
    !positive(v.maxRequests) || !uint(v.maxInputBytes) || !positive(v.maxOutputTokens) || !positive(v.reservationTokens) || v.maxOutputTokens > v.reservationTokens) fail("INVALID_INPUT", "Invalid approved batch scope")
  return { batchId: v.batchId, manifestSha256: v.manifestSha256, approvalRef: v.approvalRef, model: v.model, endpointId: v.endpointId, maxRequests: v.maxRequests, maxInputBytes: v.maxInputBytes, maxOutputTokens: v.maxOutputTokens, reservationTokens: v.reservationTokens }
}
function normalizeRequest(v: unknown): BudgetRequest {
  if (!obj(v) || ![v.requestId, v.batchId, v.experimentId, v.role, v.endpointId].every(id) || !label(v.model) || !uint(v.inputBytes) || !positive(v.maxOutputTokens)) fail("INVALID_INPUT", "Invalid budget request")
  return { requestId: v.requestId, batchId: v.batchId, experimentId: v.experimentId, role: v.role, model: v.model, endpointId: v.endpointId, inputBytes: v.inputBytes, maxOutputTokens: v.maxOutputTokens }
}
function normalizedUsage(v: unknown): ReportedUsage | undefined {
  if (!obj(v) || !(v.cachedInput === null || uint(v.cachedInput)) || !(v.reasoningOutput === null || uint(v.reasoningOutput))) return undefined
  return parseReportedUsage({ prompt_tokens: v.input, completion_tokens: v.output, total_tokens: v.total,
    ...(v.cachedInput === null ? {} : { prompt_cache_hit_tokens: v.cachedInput }), ...(v.reasoningOutput === null ? {} : { completion_tokens_details: { reasoning_tokens: v.reasoningOutput } }) })
}

export class BudgetOwner {
  private readonly file: string
  private seq = 0
  private knownSpent = 0
  private grants = new Map<string, BatchGrant>()
  private requests = new Map<string, Tracked>()
  private blocked = new Set<string>()
  private hardHalts = new Set<string>()
  private http402Continuation?: Http402ContinuationAuthorization
  private http402Readmissions: Http402ReadmissionAuthorization[] = []
  private httpErrorReadmissions: HttpErrorReadmissionAuthorization[] = []
  private activeReadmission?: { kind: "http402_readmit" | "http_error_readmit"; authorization: Http402ReadmissionAuthorization }
  private poisoned = false
  private closed = false
  private fileStamp = ""
  private constructor(private directory: string, private ownerId: string, private limit: number | null, private fd: number, private lock: ReturnType<typeof claim>) { this.file = path.join(directory, "ledger.jsonl") }

  static create(directory: string, options: { ownerId: string; limit: number | null }): void {
    if (!id(options.ownerId) || options.limit !== null && !positive(options.limit)) fail("INVALID_INPUT", "Invalid budget owner header")
    const root = path.resolve(directory)
    try { lstatSync(root) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; mkdirSync(root, { mode: 0o700 }) }
    rootPath(root)
    if (readdirSync(root).length) fail("OWNER_EXISTS", "Budget initialization requires a new or empty owned directory")
    chmodSync(root, 0o700)
    const fd = openSync(path.join(root, "ledger.jsonl"), "wx", 0o600)
    try { writeAll(fd, Buffer.from(JSON.stringify({ schema: SCHEMA, version: options.limit === null ? 2 : 1, seq: 0, at: Date.now(), kind: "owner", ownerId: options.ownerId, limit: options.limit }) + "\n")) }
    finally { closeSync(fd) }
  }
  static open(directory: string, options: { expectedOwnerId: string; expectedLimit: number | null }): BudgetOwner {
    if (!id(options.expectedOwnerId) || options.expectedLimit !== null && !positive(options.expectedLimit)) fail("INVALID_INPUT", "Invalid expected budget owner")
    const root = rootPath(directory), gate = claim(path.join(root, ".opening.lock"), options.expectedOwnerId)
    let lock: ReturnType<typeof claim> | undefined, fd: number | undefined
    try {
      const file = path.join(root, ".writer.lock")
      let old: Buffer | undefined
      try { old = readSmall(file) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
      if (old) {
        let value: any
        try { value = JSON.parse(old.toString()) } catch { fail("CORRUPT_LOCK", "Invalid budget lock; preserved for inspection") }
        if (value.schema !== "killstata_budget_lock" || value.version !== 1 || value.ownerId !== options.expectedOwnerId || !positive(value.pid) || typeof value.nonce !== "string" || !/^[a-f0-9]{32}$/.test(value.nonce)) fail("CORRUPT_LOCK", "Unknown budget lock; preserved for inspection")
        try { process.kill(value.pid, 0); fail("LOCKED", "Budget writer process is still alive") }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e }
        if (!readSmall(file).equals(old)) fail("LOCKED", "Budget writer lock changed during recovery")
        unlinkSync(file) // The opening guard excludes all other library writers; no process is killed.
      }
      lock = claim(file, options.expectedOwnerId)
      const journal = path.join(root, "ledger.jsonl"), stat = lstatSync(journal)
      if (!stat.isFile() || stat.isSymbolicLink()) fail("CORRUPT_LEDGER", "Budget ledger must be a regular file")
      fd = openSync(journal, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW)
      const owner = new BudgetOwner(root, options.expectedOwnerId, options.expectedLimit, fd, lock)
      owner.replay()
      owner.fileStamp = stamp(fd)
      for (const [requestId, request] of owner.requests) if (!request.settlement) owner.append("settle", { requestId, outcome: "unknown", usage: null, reason: "recovered_pending" })
      fd = undefined; lock = undefined
      return owner
    } catch (e) {
      if (fd !== undefined) closeSync(fd)
      if (lock) lock.release()
      if (e instanceof BudgetError) throw e
      fail("CORRUPT_LEDGER", "Budget ledger cannot be opened safely; original bytes preserved")
    } finally { gate.release() }
  }
  private live() { if (this.closed) fail("CLOSED", "Budget owner is closed"); if (this.poisoned) fail("WRITE_FAILED", "Budget persistence failed; owner is halted") }
  private ready() { this.live(); if (this.blockingReasons().length) fail("HALTED", "Budget owner has unresolved or conflicting usage") }
  private acknowledgedHttp402RequestIds(): string[] {
    const continuation = this.http402Continuation
    if (!continuation) return []
    return [...this.requests].filter(([requestId, r]) => r.settlement?.outcome === "unknown" && r.settlement.reason === "http_402" &&
      (continuation.requestIds.includes(requestId) || continuation.batches.some(g => equal(g, this.grants.get(r.reservation.batchId))))).map(([requestId]) => requestId)
  }
  private blockingReasons() {
    const readmission = this.activeReadmission?.authorization
    if (readmission) {
      const covered = equal(this.unknownRequests(), readmission.unknownRequests)
      return [...this.blocked].filter(reason => reason !== "unknown_usage" || !covered || this.hardHalts.has(reason))
    }
    if (!this.http402Continuation) return [...this.blocked]
    const acknowledged = new Set(this.acknowledgedHttp402RequestIds())
    const covered = [...this.requests].every(([requestId, r]) => r.settlement?.outcome !== "unknown" || acknowledged.has(requestId))
    return [...this.blocked].filter(reason => reason !== "unknown_usage" || !covered || this.hardHalts.has(reason))
  }
  private continuationGrantReady(grant: BatchGrant) {
    const readmission = this.activeReadmission?.authorization
    if (readmission) {
      if (!equal(readmission.batch, grant)) fail("BATCH_SCOPE", this.activeReadmission!.kind === "http402_readmit" ? "Batch is outside the explicit HTTP402 readmission" : "Batch is outside the explicit HTTP error readmission")
      return
    }
    if (!this.http402Continuation) return
    if (!this.http402Continuation.batches.some(g => equal(g, grant))) fail("BATCH_SCOPE", "Batch is outside the finite HTTP402 continuation")
    if (this.acknowledgedHttp402RequestIds().some(requestId => this.requests.get(requestId)!.reservation.batchId === grant.batchId)) fail("HALTED", "HTTP402 stopped this batch")
  }
  private normalizeHttp402Continuation(value: unknown): Http402ContinuationAuthorization {
    if (this.limit !== null || this.http402Continuation || this.http402Readmissions.length || this.httpErrorReadmissions.length || !obj(value) || !label(value.authorizationRef) ||
      !Array.isArray(value.requestIds) || !value.requestIds.length || value.requestIds.length > 32 || !value.requestIds.every(id) || new Set(value.requestIds).size !== value.requestIds.length ||
      !Array.isArray(value.batches) || !value.batches.length || value.batches.length > 3) fail("INVALID_INPUT", "Invalid finite HTTP402 continuation")
    const batches = value.batches.map(normalizeGrant)
    if (new Set(batches.map(g => g.batchId)).size !== batches.length || new Set(batches.map(g => JSON.stringify([g.model, g.endpointId]))).size !== batches.length) fail("INVALID_INPUT", "HTTP402 continuation batches must be distinct")
    const unknown = [...this.requests].filter(([, r]) => r.settlement?.outcome === "unknown")
    if (this.blocked.size !== 1 || !this.blocked.has("unknown_usage") || this.hardHalts.size || this.poisoned ||
      [...this.requests.values()].some(r => !r.settlement) || !equal(unknown.map(([requestId]) => requestId).sort(), [...value.requestIds].sort()) ||
      unknown.some(([, r]) => r.settlement?.reason !== "http_402") || batches.some(g =>
        unknown.some(([, r]) => r.reservation.batchId === g.batchId || r.reservation.model === g.model && r.reservation.endpointId === g.endpointId) ||
        this.grants.has(g.batchId) && !equal(this.grants.get(g.batchId), g))) fail("INVALID_INPUT", "Only the listed completed HTTP402 failures may be continued")
    return { authorizationRef: value.authorizationRef, requestIds: [...value.requestIds], batches }
  }
  private unknownRequests(): Http402UnknownSnapshot[] {
    return [...this.requests.values()].filter(r => r.settlement?.outcome === "unknown").map(r => ({ ...r.reservation, status: "unknown", settlement: { ...r.settlement! } }))
  }
  private normalizeHttp402Readmission(value: unknown, httpError = false): Http402ReadmissionAuthorization {
    const name = httpError ? "HTTP error" : "HTTP402"
    if (!obj(value) || !keys(value, ["authorizationRef", "ownerId", "expectedSeq", "unknownRequests", "batch"]) ||
      !label(value.authorizationRef) || value.ownerId !== this.ownerId || !uint(value.expectedSeq) || value.expectedSeq !== this.seq ||
      value.authorizationRef === this.http402Continuation?.authorizationRef || this.http402Readmissions.some(a => a.authorizationRef === value.authorizationRef) ||
      this.httpErrorReadmissions.some(a => a.authorizationRef === value.authorizationRef) ||
      !Array.isArray(value.unknownRequests) || !value.unknownRequests.length || value.unknownRequests.length > 32 || !obj(value.batch)) fail("INVALID_INPUT", `Invalid explicit ${name} readmission`)
    const batch = normalizeGrant(value.batch), unknown = this.unknownRequests()
    const matches = unknown.length === value.unknownRequests.length && new Set(value.unknownRequests.map(r => r?.requestId)).size === unknown.length && unknown.every(expected => {
      const supplied = value.unknownRequests.find((r: unknown) => obj(r) && r.requestId === expected.requestId)
      return obj(supplied) && keys(supplied, Object.keys(expected)) && Object.entries(expected).every(([key, field]) => key === "settlement"
        ? obj(supplied.settlement) && keys(supplied.settlement, Object.keys(expected.settlement)) && Object.entries(expected.settlement).every(([k, v]) => supplied.settlement[k] === v)
        : supplied[key] === field)
    })
    if (!keys(value.batch, Object.keys(batch)) || this.grants.has(batch.batchId) || this.http402Readmissions.some(a => a.batch.batchId === batch.batchId) ||
      this.httpErrorReadmissions.some(a => a.batch.batchId === batch.batchId) || this.http402Continuation?.batches.some(g => g.batchId === batch.batchId) ||
      httpError && value.authorizationRef !== batch.approvalRef || !matches || unknown.some(r => r.settlement.reason !== "http_402" && (!httpError || r.settlement.reason !== "http_401")) ||
      this.blocked.size !== 1 || !this.blocked.has("unknown_usage") || this.hardHalts.size || this.poisoned || [...this.requests.values()].some(r => !r.settlement)) fail("INVALID_INPUT", `Only the exact settled ${name} snapshot and a new batch may be readmitted`)
    const authorization = { authorizationRef: value.authorizationRef, ownerId: this.ownerId, expectedSeq: this.seq, unknownRequests: unknown, batch }
    const encoded = JSON.stringify(authorization)
    if ((httpError ? Buffer.byteLength(encoded, "utf8") : encoded.length) > 60000) fail("INVALID_INPUT", `${name} readmission snapshot exceeds the ledger record limit`)
    return authorization
  }
  private outstanding() {
    const total = [...this.requests.values()].reduce((n, r) => n + BigInt(!r.settlement || r.settlement.outcome === "unknown" ? r.reservation.reservationTokens : 0), 0n)
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) fail("RANGE_EXCEEDED", "Outstanding reservations exceed the safe integer range")
    return Number(total)
  }
  private admission(r: BudgetRequest) {
    if (this.blockingReasons().length) fail("HALTED", "Budget owner is halted")
    if (this.requests.has(r.requestId)) fail("DUPLICATE_REQUEST", "Request ID has already been reserved")
    const grant = this.grants.get(r.batchId)
    if (!grant || r.model !== grant.model || r.endpointId !== grant.endpointId || r.inputBytes > grant.maxInputBytes || r.maxOutputTokens > grant.maxOutputTokens) fail("BATCH_SCOPE", "Request exceeds the approved batch scope")
    this.continuationGrantReady(grant)
    const used = [...this.requests.values()].filter((x) => x.reservation.batchId === r.batchId).length
    if (used >= grant.maxRequests) fail("BATCH_SCOPE", "Approved batch request count is exhausted")
    const reservedTotal = BigInt(this.knownSpent) + BigInt(this.outstanding()) + BigInt(grant.reservationTokens)
    if (this.limit !== null && reservedTotal > BigInt(this.limit)) fail("LIMIT_EXCEEDED", "Insufficient remaining budget for the approved reservation")
    if (this.limit === null && reservedTotal > BigInt(Number.MAX_SAFE_INTEGER)) fail("RANGE_EXCEEDED", "Approved reservation exceeds the safe integer accounting range")
    return grant
  }
  private apply(row: Row) {
    switch (row.kind) {
      case "grant": {
        const grant = normalizeGrant(row)
        if (this.blockingReasons().length || this.grants.has(grant.batchId)) fail("CORRUPT_LEDGER", "Duplicate or halted batch grant")
        this.continuationGrantReady(grant)
        this.grants.set(grant.batchId, grant); return
      }
      case "http402_continue":
        this.http402Continuation = this.normalizeHttp402Continuation(row); return
      case "http402_readmit": {
        const authorization = this.normalizeHttp402Readmission({ authorizationRef: row.authorizationRef, ownerId: row.ownerId, expectedSeq: row.expectedSeq, unknownRequests: row.unknownRequests, batch: row.batch })
        this.http402Readmissions.push(authorization); this.activeReadmission = { kind: "http402_readmit", authorization }; return
      }
      case "http_error_readmit": {
        if (!keys(row, "schema version seq at kind authorizationRef ownerId expectedSeq unknownRequests batch".split(" ")) || row.expectedSeq !== row.seq - 1) fail("CORRUPT_LEDGER", "Invalid HTTP error readmission record")
        const authorization = this.normalizeHttp402Readmission({ authorizationRef: row.authorizationRef, ownerId: row.ownerId, expectedSeq: row.expectedSeq, unknownRequests: row.unknownRequests, batch: row.batch }, true)
        this.httpErrorReadmissions.push(authorization); this.activeReadmission = { kind: "http_error_readmit", authorization }; return
      }
      case "reserve": {
        const request = normalizeRequest(row), grant = this.admission(request)
        if (row.reservationTokens !== grant.reservationTokens) fail("CORRUPT_LEDGER", "Reservation disagrees with approved grant")
        this.requests.set(request.requestId, { reservation: { ...request, reservationTokens: grant.reservationTokens, seq: row.seq } }); return
      }
      case "settle": {
        const request = this.requests.get(row.requestId)
        if (!request || request.settlement || !["completed", "incomplete", "unknown"].includes(row.outcome)) fail("CORRUPT_LEDGER", "Invalid settlement transition")
        let settled: Settlement
        if (row.outcome === "unknown") {
          if (row.usage !== null || !label(row.reason)) fail("CORRUPT_LEDGER", "Unknown settlement must retain its reservation")
          settled = { outcome: "unknown", usage: null, reason: row.reason, seq: row.seq }; this.blocked.add("unknown_usage")
        } else {
          const usage = normalizedUsage(row.usage)
          if (!usage || BigInt(this.knownSpent) + BigInt(usage.total) > BigInt(Number.MAX_SAFE_INTEGER)) fail("CORRUPT_LEDGER", "Invalid known usage")
          settled = { outcome: row.outcome, usage, seq: row.seq }; this.knownSpent += usage.total
          if (usage.total > request.reservation.reservationTokens) this.blocked.add("reservation_exceeded")
          if (this.limit !== null && BigInt(this.knownSpent) + BigInt(this.outstanding()) - BigInt(request.reservation.reservationTokens) > BigInt(this.limit)) this.blocked.add("limit_exceeded")
        }
        request.settlement = settled; return
      }
      case "halt":
        if (!label(row.reason)) fail("CORRUPT_LEDGER", "Invalid halt reason")
        this.blocked.add(row.reason); this.hardHalts.add(row.reason); return
      default: fail("CORRUPT_LEDGER", "Unknown budget ledger record")
    }
  }
  private replay() {
    const chunk = Buffer.alloc(64 * 1024); let carry = "", position = 0, expectedSeq = 0
    const decoder = new TextDecoder("utf-8", { fatal: true })
    for (;;) {
      const length = readSync(this.fd, chunk, 0, chunk.length, position); position += length
      carry += decoder.decode(chunk.subarray(0, length), { stream: length !== 0 })
      let index
      while ((index = carry.indexOf("\n")) >= 0) {
        const line = carry.slice(0, index); carry = carry.slice(index + 1)
        if (!line || line.length > 65536) fail("CORRUPT_LEDGER", "Invalid budget ledger line")
        let row: Row
        try { row = JSON.parse(line) } catch { fail("CORRUPT_LEDGER", "Invalid budget ledger JSON; no bytes removed") }
        if (!obj(row) || row.schema !== SCHEMA || row.version !== (this.limit === null ? 2 : 1) || row.seq !== expectedSeq || !uint(row.seq) || !uint(row.at)) fail("CORRUPT_LEDGER", "Budget ledger schema or sequence is invalid")
        if (expectedSeq === 0) {
          if (row.kind !== "owner" || row.ownerId !== this.ownerId || row.limit !== this.limit) fail("OWNER_MISMATCH", "Budget owner ID or limit does not match the fixed control owner")
        } else this.apply(row)
        this.seq = expectedSeq++
      }
      if (carry.length > 65536) fail("CORRUPT_LEDGER", "Budget ledger line is too large")
      if (!length) break
    }
    if (expectedSeq === 0 || carry.length) fail("CORRUPT_LEDGER", "Budget ledger is empty or has an incomplete tail; no truncation")
  }
  private append(kind: string, fields: Row) {
    this.live()
    if (this.limit === null && !uint(this.seq + 1)) fail("RANGE_EXCEEDED", "Budget sequence exceeds the safe integer range")
    const row = { schema: SCHEMA, version: this.limit === null ? 2 : 1, seq: this.seq + 1, at: Date.now(), kind, ...fields }
    try {
      if (!readSmall(path.join(this.directory, ".writer.lock")).equals(this.lock.bytes)) throw Error("writer lock changed")
      const pathStat = lstatSync(this.file), openStat = fstatSync(this.fd)
      if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.ino !== openStat.ino || pathStat.dev !== openStat.dev || stamp(this.fd) !== this.fileStamp) throw Error("ledger changed outside writer")
      writeAll(this.fd, Buffer.from(JSON.stringify(row) + "\n"))
      this.fileStamp = stamp(this.fd); this.apply(row); this.seq = row.seq
      return row.seq
    } catch { this.poisoned = true; this.blocked.add("persistence_failed"); fail("WRITE_FAILED", "Budget persistence failed; no further requests are allowed") }
  }
  registerBatch(raw: BatchGrant): void {
    this.ready(); const grant = normalizeGrant(raw), existing = this.grants.get(grant.batchId)
    this.continuationGrantReady(grant)
    if (existing) { if (equal(existing, grant)) return; this.append("halt", { reason: "grant_conflict", batchId: grant.batchId }); fail("CONFLICT", "Approved batch scope conflicts with the existing grant") }
    this.append("grant", grant)
  }
  /** 可信operator的一次有限授权；仅免停止标记，原unknown与全部预留不变。 */
  authorizeHttp402Continuation(raw: Http402ContinuationAuthorization): void {
    this.live(); const authorization = this.normalizeHttp402Continuation(raw)
    this.append("http402_continue", authorization)
  }
  /** 可信operator确认单一新批次；旧账不变，新增unknown立即使本次准入失效。 */
  authorizeHttp402Readmission(raw: Http402ReadmissionAuthorization): void {
    this.live(); const authorization = this.normalizeHttp402Readmission(raw)
    this.append("http402_readmit", authorization)
  }
  /** 精确401/402终态快照仅准入单一新批；原unknown及其预留不变。 */
  authorizeHttpErrorReadmission(raw: HttpErrorReadmissionAuthorization): void {
    this.live(); const authorization = this.normalizeHttp402Readmission(raw, true)
    this.append("http_error_readmit", authorization)
  }
  assertBatchReady(batchId: string): void {
    this.ready(); const grant = this.grants.get(batchId)
    if (!grant) fail("BATCH_SCOPE", "Batch has no approved grant")
    this.continuationGrantReady(grant)
  }
  reserve(raw: BudgetRequest): Reservation {
    this.ready(); const request = normalizeRequest(raw), grant = this.admission(request)
    this.append("reserve", { ...request, reservationTokens: grant.reservationTokens })
    return structuredClone(this.requests.get(request.requestId)!.reservation)
  }
  settle(requestId: string, input: SettlementInput): Settlement {
    this.live()
    const request = this.requests.get(requestId)
    if (!request) { this.append("halt", { reason: "unreserved_settlement" }); fail("UNKNOWN_REQUEST", "Cannot settle an unreserved request") }
    const value: SettlementInput = obj(input) && ["completed", "incomplete", "unknown"].includes(input.outcome) ? input : { outcome: "unknown", reason: "invalid_settlement" }
    const usage = value.outcome === "unknown" ? undefined : parseReportedUsage(value.rawUsage)
    const proposed: Omit<Settlement, "seq"> = usage && (request.settlement !== undefined || BigInt(this.knownSpent) + BigInt(usage.total) <= BigInt(Number.MAX_SAFE_INTEGER))
      ? { outcome: value.outcome as "completed" | "incomplete", usage }
      : { outcome: "unknown", usage: null, reason: safeReason(value.reason, value.outcome === "unknown" ? "unknown_final_usage" : "missing_or_invalid_usage") }
    if (request.settlement) {
      const { seq, ...existing } = request.settlement
      if (equal(existing, proposed)) return structuredClone(request.settlement)
      this.append("halt", { reason: "settlement_conflict", requestId }); fail("CONFLICT", "Conflicting terminal usage; owner halted")
    }
    this.append("settle", { requestId, ...proposed })
    return structuredClone(request.settlement!)
  }
  snapshot(): BudgetSnapshot {
    const outstandingReservation = this.outstanding(), blockedReasons = this.blockingReasons(), blocked = blockedReasons.length > 0 || this.poisoned
    const acknowledgedRequestIds = this.acknowledgedHttp402RequestIds()
    return structuredClone({ ownerId: this.ownerId, limit: this.limit, seq: this.seq, knownSpent: this.knownSpent, outstandingReservation, availableTokens: blocked || this.limit === null ? null : this.limit - this.knownSpent - outstandingReservation, blocked, blockedReasons, requestCount: this.requests.size,
      batches: [...this.grants.values()].map((grant) => ({ ...grant, usedRequests: [...this.requests.values()].filter((r) => r.reservation.batchId === grant.batchId).length })),
      requests: [...this.requests.values()].map((r) => ({ ...r.reservation, status: r.settlement?.outcome ?? "pending", ...(r.settlement ? { settlement: r.settlement } : {}) })),
      ...(this.http402Continuation ? { http402Continuation: { ...this.http402Continuation, acknowledgedRequestIds,
        blockedBatchIds: [...new Set(acknowledgedRequestIds.map(requestId => this.requests.get(requestId)!.reservation.batchId))] } } : {}),
      ...(this.http402Readmissions.length ? { http402Readmissions: this.http402Readmissions } : {}),
      ...(this.httpErrorReadmissions.length ? { httpErrorReadmissions: this.httpErrorReadmissions } : {}) })
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    try { closeSync(this.fd) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EBADF") throw e }
    this.lock.release()
  }
}
