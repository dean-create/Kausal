# d2a isolated archive candidate

No real source/tests/docs changed. The candidate contains only two new files and a copied fixed public contract. No Worker/model/Provider/credentials/experiment owner calls. No subagent used.

API: CapabilityStore(dataRoot, now=Date.now), read(bindingId), begin(bindingId,runId,expectedRevision), record(bindingId,expectedRunId,name,check). Binding is exactly 64 lowercase hex; run is 1-80 safe ASCII. true means accepted, including same-current-run and identical-record noops. Caller mints fresh run IDs and preserves the original revision; giving an old run a newly read revision is outside this store's replay guarantee. No run-ID log or lifetime run cap.

Evidence: red-cas.log 0/19 (new API placeholder unimplemented); green-first.log 19/0/465. Adversarial reason type test found actual array-to-string enum acceptance: red-reason-type.log 19/1. After strict string guard: green-final.log 20/0/481; types-final.log exit0. All fixtures are in the candidate's own .cache.

Three failure modes checked: (1) fabricated verified/unsupported, missing minima, non-string reason/overflow/free-text fields are rejected with unchanged bytes; (2) delayed old-run/old-revision and cross-binding writes are rejected, including after reopen, while exact duplicates are byte/revision noops; (3) real unwritable directory, malformed/versioned/oversized/invalid-UTF8 history and symlink/hardlink targets return unavailable/refuse writes while preserving original bytes. Same-revision content changes, missing known history and revision overflow are also rejected. 200 successive CAS new runs remain one bounded file.

Filesystem: one at-most64KiB 0600 snapshot per binding, 0700 capability directory; bounded same-FD O_NOFOLLOW read and metadata checks; fresh O_EXCL temporary FD, fsync, atomic rename; FD cleanup on all paths. Single Gateway writer only. No cross-process locking, invoice/credential authority, power-loss durability guarantee, or complete real-probe verification is claimed. Minimum evidence counts are validation, not authentication. No real-source/full gate/HTTP/Web/Provider acceptance applies to this isolated candidate.

Patch: candidate.patch adds the two files under the normal package paths. Root owns integration, spec/contract changes and independent review. See baseline.json/baseline-check.json and candidate-pin.json before applying.

## Independent damaged-history fix (latest candidate)

The independent script reproduced 0/1: first version99 read created only an in-memory failure, with no valid latest snapshot; moving the file away then incorrectly allowed begin(revision0) to write a fresh revision1. The permanent file-moved and whole-directory-moved cases reproduced 20/2 before the fix. Only the two missing-history branches in load now require both latest and failures to be absent before returning fresh. No other source logic changed.

Independent original: damaged-history-independent-red.log 0/1 -> damaged-history-independent-green.log 1/0/3. Permanent suite: damaged-history-permanent-red.log 20/2 -> damaged-history-permanent-green.log 22/0/493. damaged-history-types-green.log exit0. Both new paths preserve the renamed original bytes, create no new archive or directory, and remain unavailable/revision0. Original 20 tests remain unchanged; all earlier red/green logs are retained.

Before snapshot: before-damaged-history-freeze contains the original 17 pinned files plus original candidate-pin.json and preservation.json. Original candidate pin SHA70015552cb91ea15423b35cc6e2bfdf8bd11dc8cdc2f85fbbb457335eee517bf. damaged-history-fix.patch shows the narrow change; candidate.patch is the full two-file add patch. Real source remains untouched; d2b implementation is paused. This is protection for failed history observed by the same Store, without a new durable failure-marker protocol.
