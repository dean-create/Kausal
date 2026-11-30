# a3c1a independent review

Conclusion: no reproduced issue blocks applying the six pinned target files. This is a stable file-copy/parse/cache consistency slice, not source signing, cache authentication, OS isolation, complete effective readSpec/coordinates/row-ID integration, or scientific acceptance.

- candidate-pin.json SHA256 4ce28fa01fae3a0e5f53c5972dff30c3196cf55b90abdb554f636d479d94fdc9, six target hashes and patch hash verified.
- 50 real baseline files unchanged before/after; 47 unchanged copied baseline files and exactly protocol/tables/execute changed; 3 new targets are the helper and two test files. Original table tests byte-identical (18+3=21); old execute assertion AST identical; public reader signature identical. All four loader functions, _load and conversions unchanged by AST; shared snapshot body AST identical to original protocol body.
- Fresh related plus independent run: 111 passed / 16 existing execute warnings / 28 subtests, exit 0. See run-results.json and fresh-related-and-independent.log. 103 are supplied related tests and 8 independent tests.
- Snapshot bypass mutation: 2 failed, correct parsed-value differences; receipt rehash-original mutation: 2 failed, correct SHA mismatch/hash-call count differences. Both exit 1 and are isolated under mutations/. The reviewed source itself remains unchanged.

## Adversarial failure modes and evidence

1. Original changes between sniff/load/hash: supplied before/after-parse cases pass; independent post-copy os.replace retains A/shaA then next read returns B/shaB; bypass-snapshot mutation deterministically fails two cases. Snapshot SHA is computed once and reused for confirmation/cache/receipt.
2. Wrong confirmation or poisoned/cross-source cache: wrong expected B with captured A actually raises DATA_FINGERPRINT_MISMATCH before _load/cache; prior schema2 poison is retained byte-for-byte and ignored; new schema hot reads preserve values while projecting current filename/confirmed flag. Supplied schema1 test also passes. No cache authentication is claimed.
3. Mutation/copy failure/downstream error or success-path temp leak: actual same-size write with mtime restored, copy-time replacement and existing real write all reject before parsing/cache; helper copy/temp errors retain code/field/messages; parser/runner/hash OSError retain downstream boundaries; normal/error paths clean copies; receipt, stderr and cached JSON/parquet contain no snapshot path. The old execution tests pass unchanged except mechanical mock namespace.

## Evidence corrections

The first independent os.replace-during-copy probe expected an old-FD success. It actually raised DATA_SNAPSHOT_UNSTABLE because replacement changes source FD ctime, consistent with inherited comparison. No product code was changed; the final probe asserts the stronger refusal, no parser/cache and cleanup, and a separate post-copy replacement probe asserts A/shaA consistency. The initial failing log is retained. First pytest wrapper used zsh read-only variable `status`; full pytest output was green, wrapper exit was 1. run_review.py records subprocess return codes directly and the fresh complete run exits 0.

Review-only writes are under this owned .cache directory. Candidate, real source, old inputs/cache and credentials were not changed; no Provider/private Excel/install/commit/child agent was used. Full public suite/native/Web acceptance is outside this targeted review. Skills read: requesting-code-review, verification-before-completion.
