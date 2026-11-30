# d2a isolated pure archive

Only capabilities.ts and its test are candidates; contract is a copied fixed public dependency. No Worker, credentials, owner, HTTP, Web or model calls.

API: CapabilityStore(dataRoot, now=Date.now); read(bindingId); begin(bindingId, runId, expectedRevision); record(bindingId, expectedRunId, name, check). Binding IDs are 64 lowercase hex; run IDs are 1-80 safe ASCII characters. Boolean true means accepted; same current run / identical check are idempotent without byte or revision changes. New run requires expectedRevision equal to current persisted revision, including missing=0. Caller must mint new run IDs and keep the original expected revision; the store does not prevent a trusted caller reopening an old ID with a newly read revision. record requires exact current run.

One bounded 0600 snapshot per binding, 0700 directory, same-FD bounded no-follow read and atomic write. Missing read never creates paths. Bad history is preserved/unavailable; begin cannot replace it. Single Gateway writer, no cross-process locking or authentication. No run-history array or lifetime run limit. Invalid records are rejected before IO; finite reason/state/evidence checks are minima, not proof a real probe occurred. No free text, URL, nonce, key, key hash, or raw errors stored.

Root owns all real-source integration and later identity/controller. Full gates and Provider acceptance do not apply to this isolated candidate.
