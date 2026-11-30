# SM label candidate independent review

No actionable finding in this slice. Candidate7 pins and real28 baseline files match before/after; the copied29 Python source/test files remain unchanged. Function AST comparison shows only _from_statsmodels differs from current baseline; SCHEMA_VERSION remains1. No production/candidate/dependency/LM changes were made by this review.

Related candidate tests:49 passed,46 subtests,1 existing rank-deficient legacy warning (related.log). Additional independent tests:3 passed (independent-final.log): conflicting model.exog_names cannot override original params.index; formula categorical/transformed terms and explicit normal robust results retain order and exact numeric arrays; the new posthoc ndarray branch preserves duplicate/empty labels through v1 load_result and CSV. The helper checks estimates/SE/t/p/CI/vcov, df/nobs/use_t and repeated JSON/CSV bytes.

One bounded targeted mutation in a separate copy prefers model.exog_names over params.index. The conflict test fails at the exact exported label assertion (priority-mutation.log), confirming this guard is meaningful. Root's existing removal-red was not rerun.

Three failure modes checked: original label priority lost (conflict + mutation); missing/misaligned labels broke fallback or posthoc names lost (candidate None/wrong-length/const/HC1/HC3 tests and independent transformed HC2); numeric/schema/CSV/legacy changes (exact comparisons and v1 empty/duplicate round trips). No issue reproduced in candidate; no widening to future inference/v2 or scientific validity.

Root should merge the separately reviewed LM function patch serially and verify both function pins. This review covers only the SM candidate and local synthetic tests, not a combined live-source gate.
