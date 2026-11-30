# a3c2 independent review

No actionable defect found in the frozen scope. Reviewed tables.py and the new test_table_row_id.py only; actual source tree not applied.

- Pins: both targets, candidate-manifest file bytes and patch SHA verified. Baseline131 vs actual tree: no drift. Candidate132 and author targeted before/after match. Only read_table changed at top-level AST granularity. Independent copy began without pyc; 24 test-generated pyc were retained outside the copy. All132 sources unchanged after checks.
- Exact author selection: 201 passed / 571 subtests / 16 pre-existing warnings, exit0. See targeted-command.json and targeted.log.
- Independent probes: 4 passed, exit0. See test_independent_row_id.py and independent.log.
- Three separate processes compare baseline, candidate omitted and candidate explicit None: cold/hot/no-cache values, dtypes, index, complete receipt, cache keys and metadata bytes identical. Cache bytes unchanged in every run. See default-comparison.json.

Three failure categories checked:

1. Wrong row coordinates or digest: independently specified effective read spec and byte-framed hashes match CSV logical positions [3,5,6] and original source SHA. Source frame values/order/dtypes/index preserved; trailing identity is StringDtype. Author continuous-position and alias-in-spec mutation logs fail the intended assertions.
2. Mutable cache used for ID issuance: complete cache pair was warmed, then values and coordinates forged; ordinary hot read confirms forged values are accepted. Opt-in True/False each call real _load once, return original values/coordinates, perform zero cache IO, and preserve cache/source bytes. Later default read has no ID pollution. Cache-bypass mutation fails target metadata-access and cache-creation assertions.
3. Validation/cleanup errors: actual bad types, control/surrogate characters and 257-byte names reject INVALID_ARGUMENT/row_id_column before other input iteration or _resolve. A 256-byte name succeeds. Final-name x_2 conflicts reject for both populated and empty tables before identity helper. Parser/helper exceptions retain identity; length mismatch rejects. Every recorded stable copy is absent after failures; original bytes preserved.

Limits: no public/private full suite, CLI, Provider, credential operation or real OLE XLS acceptance. Large XLSX repeated-parse cost is unmeasured. Declared IDs do not authenticate source/cache/attrs/later values or fitted samples; save_result integration remains outside scope.

Reporting-only errors are retained in report-script-errors.log; product tests remained green.

Skills: requesting-code-review, verification-before-completion.
