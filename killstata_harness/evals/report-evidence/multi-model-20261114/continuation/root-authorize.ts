import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { BudgetOwner } from "../http402-continuation-prepare-20261114/Snapshot-multi-03/evals/runner/budget"
import { PLAN_CONTROL_DIR, PLAN_OWNER_ID, PLAN_LIMIT } from "../http402-continuation-prepare-20261114/Snapshot-multi-03/evals/runner/experiment"
const frozen = path.resolve(import.meta.dir, "../http402-continuation-prepare-20261114/Snapshot-multi-03")
const h = path.resolve(import.meta.dir, "../.."), ledger = path.join(PLAN_CONTROL_DIR, "ledger.jsonl")
const before = readFileSync(ledger), archived = readFileSync(path.join(h, "evals/report-evidence/multi-model-20261114/owner-before-continuation.jsonl"))
if (!before.equals(archived)) throw Error("Original ledger changed; stop for review")
const bytes = readFileSync(path.join(frozen, "batch/http402-authorization.json"))
if (createHash("sha256").update(bytes).digest("hex") !== "5846294ea7834d605b127ec68ff6033580b03681458cdef51abfd7cde1dd797c") throw Error("Reviewed authorization changed")
const authorization = JSON.parse(bytes.toString("utf8"))
if (authorization.authorizationRef !== "user-http402-exception-20261114" || JSON.stringify(authorization.requestIds) !== JSON.stringify(["9bc0e8bb-f226-46e4-9fc1-10262a479dd7"]) || authorization.batches.length !== 3) throw Error("Reviewed scope changed")
const owner = BudgetOwner.open(PLAN_CONTROL_DIR, { expectedOwnerId: PLAN_OWNER_ID, expectedLimit: PLAN_LIMIT })
try {
  const old = owner.snapshot()
  if (old.knownSpent !== 18318 || old.outstandingReservation !== 1004096 || !old.blocked) throw Error("Original accounting changed")
  owner.authorizeHttp402Continuation(authorization)
  const current = owner.snapshot(), after = readFileSync(ledger)
  if (!after.subarray(0, before.length).equals(before) || JSON.stringify(old.requests) !== JSON.stringify(current.requests) || current.knownSpent !== old.knownSpent || current.outstandingReservation !== old.outstandingReservation || current.blocked || current.seq !== old.seq + 1) throw Error("Authorization did not preserve accounting")
  console.log(JSON.stringify({ authorizationRef: authorization.authorizationRef, oldSeq: old.seq, newSeq: current.seq, originalPrefixPreserved: true, oldRequestsUnchanged: true, knownSpent: current.knownSpent, outstandingReservation: current.outstandingReservation, blocked: current.blocked, continuation: current.http402Continuation }))
} finally { owner.close() }
