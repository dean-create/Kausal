# RuntimeIdentity independent review

Frozen candidate pin: c8e9228c4ecfbeda38a8f02054baca1d4558f20d12a855e06a3f988beae70711. All 53 pinned artifacts and 20 real-source baselines remain unchanged; copied source also matches.

Pure synthetic suite: 35 pass, 0 fail, 212 assertions; strict types exit 0. RPC bytes normalize exactly to baseline by undoing only the environment extraction; SDK old identity bytes are an exact prefix.

Adversarial verification:
1. Mixed/stale/restored assets: staged read interposition and post-capture write/replace/move tests reject and preserve the failure cache. The independent guard-only mutant fails its true/false assertion (not infrastructure). A first mutant copy omitted its fixture cache directory; the ENOENT log is retained separately.
2. Missing/malformed/linked artifacts and bad version/output: synthetic cases reject before or after the single bounded CLI as appropriate. Existing manifest/package checks are reused; metadata is finite, cloned, and excludes path/secret/CLI text.
3. Process/environment failure: synthetic combined-output overflow, nonzero exit, spawn failure and 10-second timeout reject with finite codes; timeout checks the owned group no longer runs. Base RPC environment ordering/override values remain equivalent and do not inherit host secrets.

Reviewed the pinned author's dev/release one-CLI smoke evidence (20/129 assets unchanged), without repeating actual CLI or building a release. No Provider/credentials, real-source/candidate changes, Worker/ProbeTarget/controller execution or code-signature/executed-code authentication validated. Exact five-file application is reviewable; Root owns actual-tree smoke and integration.
