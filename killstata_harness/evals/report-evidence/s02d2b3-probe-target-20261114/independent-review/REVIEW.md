# d2b3 independent review

Conclusion: no reproduced issue blocks applying the eight pinned files. Only fixed Target/config/type/DEV source mechanics are reviewed. Adapter request guard, SDK init crosscheck, controller, HTTP routes, archive writes, actual self-test, permission and budget authorization remain outside this slice.

## Pin and scope

- candidate-pin.json SHA256 c508efec317722ea210823d5347f106561b3269086ea4e72feb7cc4775b332c1
- candidate.patch SHA256 4ec44a912d6480be5a25225d6f51dedbd692b6145ef9376b6fe9b01f58667ff2
- probe-target.ts SHA256 a55af6988613098e6e1822eaa47c33784afce705617580e9b260238f0ed439a6
- All eight target hashes and all 55 candidate source hashes match. Real 51 baseline hashes unchanged before/after; own copied 55 original sources unchanged.
- settings change extracts config-only route/validation with ordinary return field order and apiKey priority retained. HTTP only moves/reexports the existing GatewayExperiment type; fresh transpilation test confirms type-only module has no runtime imports. DEV and fixture lists add exactly Target/settings/providers/type module. No real Adapter/Worker/route/Store invocation is introduced.
- Final opaque nonempty credential behavior is verified by the supplied fresh test; old before-opaque pin is not approved or used.

## Fresh evidence

91 pass / 0 fail / 757 expect calls across ten files, comprising 86 supplied non-CLI tests plus five independent probes. See fresh-no-cli.log and fresh-no-cli.json. Strict typecheck exit 0, no output; includes candidate gateway/SDK plus independent tests. Reviewer did not execute the runtime-identity CLI fixture file or repeat actual CLI/Provider work. Author final 106/0/825/10 and runtime fixture results were read as author evidence, not relabeled independent execution.

Independent probes:
- Handwritten canonical descriptor JSON byte oracle matches binding SHA, covering exact query-preserving Adapter endpoint, provider/model/protocol/extraBody/runtime facts/probeVersion/generation, without key.
- Raw secret-bearing rejected values from runtime, credential metadata and credential capture yield only finite availability/reasonCode; their toJSON is never called.
- Provider maxTokensField getter and nested extraBody toJSON getter are rejected with invocation counts exactly zero.
- Actual settings-route change or Runtime invalidation injected after key capture returns unavailable without private upstream.
- Experiment Target remains available with original accounting reference while reserve/settle spies that would reject authorization are never called; normal credential function remains uncalled. Availability is identity readiness, not budget approval.

## Three adversarial failure modes

1. Incomplete/wrong binding could reuse results for another route or implementation. Fixed-byte descriptor oracle, supplied query/model/protocol/runtime/probeVersion tests pass. Author query-omission mutant actually fails changed-binding assertion. DEV four-source omission mutant actually fails availability assertion; source and fixture arrays match. Those CLI mutation logs were only inspected.
2. Captured request could mutate or revive after changed source. Supplied deep-freeze/key-order/omission, credential/route/runtime sticky false and metadata-observed mismatch cases pass; independent post-key route/runtime mismatches really reject. Author sticky-current mutant fails expected false assertion. Exact opaque key stays private and untrimmed; env hot-change non-guarantee remains as specified.
3. Experiment could borrow normal configuration/new accounting or unsafe JSON could execute/leak secrets. Supplied experiment-first/ref/deniedRoots/no-fallback cases and independent no-reserve/no-settle tests pass. Author accounting clone mutant fails strict identity assertion. Nested JSON/native bounds/error/getter/toJSON probes actually reject invalid inputs without executing hooks; finite failures contain no synthetic secret/URL.

## Limits and preserved evidence

Four author mutation logs were checked: each has one intended assertion failure and exit 1, not setup/loading failure. They precede final opaque-key/optional-undefined adjustments; the changed anchors and intended assertions remain in the final source, and final fresh positive tests cover them. Per instruction they were not rerun or expanded. Their result is author mutation evidence.

Only owned review cache was written. Candidate, real sources/dependencies/old inputs and actual credentials were untouched. No CLI, Provider, install, commit or child agent. Skills read/applied in this independent review context: requesting-code-review, verification-before-completion. No source signing/complete runtime or remote capability claim.
