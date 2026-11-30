# a3c1b independent review

Conclusion: no reproduced issue blocks applying the two pinned files. This slice records declarative effective readSpec and original read positions; it does not add row-ID columns, managed trust, model sample binding, source/cache authentication or scientific acceptance.

## Freeze verification

- tables.py SHA256 5dc1c7bec4c1bd6abf51a9418768ca12e8b16abc41581f0ff16e20577931f81d
- test_table_read_metadata.py SHA256 4ff458c9ad85bbe75d3e0f714d2bdfbc88ed15cb3fe38150e7447a46c85a9416
- Independent manifest was reconstructed from 130 real baseline hashes plus the two authorized targets: 131 nongenerated files, no pyc copied. It equals the author source mapping. Before/after real, candidate and review original-source hashes show no drift.
- Initial author manifest pin 3e69...2430 was a compact canonical mapping digest mislabeled as a file-byte SHA. The preparation assertion failed before any pytest; this was an evidence metadata failure, not a product-test failure. Original discrepancy is retained in pin-mismatch-initial.json. Root authorized continuing from two target hashes and baseline130. Author preserved before-pin-correction artifacts and corrected freeze/report only; current manifest bytes b5b580d0...8f20 and corrected freeze 6c373b78...39ca match the supplied correction record. Target files never changed during review.

## Scope and compatibility

AST comparison: only existing _read_table_from_snapshot changed; two validation helpers added. Public read_table signature, all four loaders, _load, _trim, _names, _convert and all other existing functions/classes are identical. Existing tests were not edited. Runtime source snapshot/sniff/load/confirmation uses the same stable copy. _versions is captured once for lookup/receipt/spec. Names/NA semantics are canonicalized only in effective metadata; original conversion and default frame remain intact.

## Fresh verification

One run of the exact ten-file 190-test related selection plus four independent tests: 194 passed / 16 existing execute warnings / 549 subtests, exit 0, 12.18s. See fresh-related.json/log. No repeated green test run or full-public rerun was performed. Author public evidence 461/26 warnings/881 subtests was read separately; actual-tree public gate belongs to Root.

Independent probes:
- Handwritten full CSV effective spec, quoted-newline logical positions [2,4,5], NA/whitespace rows retained; manual domain prefix + u64be length + canonical JSON SHA matches make_read_identity.read_sha256, and generated identity suffixes are 2/4/5.
- Same bytes under different filenames, text names versus confirmed duplicate indexes, duplicate NA list versus generator produce the same effective spec and pure identity namespace/IDs.
- Four actual synthetic cases (CSV, header-zero CSV, sparse SpreadsheetML, XLSX bool/date/empty/footer) compare equal to the frozen original reader in values/dtypes/index and every old receipt field. Sparse positions independently [2,5], XLSX [2,4].
- Excel schema4 entries with invalid codec/delimiter/sheet/merged flag really call parser once, return correct source frame/positions and preserve both bad cache files byte-for-byte.

## Three adversarial failure modes

1. Coordinates could be renumbered after deletion or count physical text lines. Actual multiline CSV, sparse XML and empty-row XLSX hand oracles pass; author final continuous-position mutant fails [2,3] versus [2,4] assertion. Enumerate occurs before header/footer slice and original empty-kind filtering; formula check remains before filtering.
2. Effective metadata/hash could misstate actual codec/rules or distinguish equivalent selections. Full manual spec/framed-hash oracle and cross-name/index/NA pure hash equivalence pass. Author fixed-codec mutant fails actual gb18030 codec assertion. Real decode outputs, selected sheet and actual branch decisions are recorded; no filename/path/confirmation/status/stats enter effective spec.
3. Malformed cache metadata or pair could be accepted or overwritten. Supplied malformed coordinate/type/order/count/codec/old schema and bad-IO pairs actually reparse, keep originals and do not invent positions; independent Excel branch invalid cases also pass. Normal hot hit does not _load. Author skip-cache-validation mutant has 23 bad-metadata failures; skip-column-count mutant specifically fails cases22/23 because parser was not called. Those retained author mutations were inspected, not rerun or expanded.

True XLS parsing is not independently validated: supplied xls case is explicitly a loader-contract stub. Only synthetic owned inputs were used. No CLI/Provider/key/private Excel/dependency install/commit/child agent. All reviewer writes are under this owned cache. Skills read/applied: requesting-code-review and verification-before-completion.
