from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd


def did2s_timing_diagnostics(
    frame: pd.DataFrame,
    *,
    treatment_var: str,
    entity_var: str,
    time_var: str,
    relative_time_var: str,
) -> dict[str, Any]:
    """Check the DID2S timing contract from observed treatment history.

    A cohort column is intentionally not part of this contract: the estimator
    derives first treatment from treatmentVar grouped by entityVar.
    """

    entity = frame[entity_var]
    treatment = pd.to_numeric(frame[treatment_var], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
    time = pd.to_numeric(frame[time_var], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
    relative_time = pd.to_numeric(frame[relative_time_var], errors="coerce").to_numpy(dtype=float, na_value=np.nan)

    valid_treatment = np.isfinite(treatment) & np.isin(treatment, (0.0, 1.0))
    valid_time = np.isfinite(time)
    valid_entity = entity.notna().to_numpy()
    valid_history = valid_treatment & valid_time & valid_entity

    history = pd.DataFrame({
        "entity": entity.to_numpy(),
        "treatment": treatment,
        "time": time,
        "valid": valid_history,
    })
    unit_history_valid = history.loc[history["entity"].notna()].groupby("entity", sort=False)["valid"].all()
    unit_valid = entity.map(unit_history_valid).fillna(False).to_numpy(dtype=bool) & valid_entity

    first_treatment_by_entity = (
        history.loc[valid_history & (treatment == 1.0)]
        .groupby("entity", sort=False)["time"]
        .min()
    )
    first_treatment = entity.map(first_treatment_by_entity).to_numpy(dtype=float, na_value=np.nan)
    ever_treated = unit_valid & np.isfinite(first_treatment)
    never_treated = unit_valid & ~ever_treated

    ordered_history = history.loc[valid_history].sort_values(["entity", "time"], kind="stable")
    treatment_changes = ordered_history.groupby("entity", sort=False)["treatment"].diff()
    treatment_reversal_rows = int((treatment_changes < 0).sum())

    treated_rows = ever_treated & valid_time
    expected_relative_time = time - first_treatment
    treated_mismatch = treated_rows & (
        ~np.isfinite(relative_time) |
        ~np.isclose(relative_time, expected_relative_time, rtol=0, atol=1e-9)
    )
    never_treated_mismatch = never_treated & valid_time & ~np.isneginf(relative_time)
    sentinel_on_treated = treated_rows & np.isneginf(relative_time)
    treatment_levels = sorted({int(value) for value in treatment[valid_treatment]})
    invalid_relative = ~(np.isfinite(relative_time) | np.isneginf(relative_time))

    diagnostics: dict[str, Any] = {
        "treatmentVar": treatment_var,
        "entityVar": entity_var,
        "timeVar": time_var,
        "relativeTimeVar": relative_time_var,
        "treatmentLevels": treatment_levels,
        "invalidTreatmentRows": int((~valid_treatment).sum()),
        "missingEntityRows": int((~valid_entity).sum()),
        "invalidTimeRows": int((~valid_time).sum()),
        "invalidRelativeTimeRows": int(invalid_relative.sum()),
        "treatmentReversalRows": treatment_reversal_rows,
        "treatedRelativeTimeMismatchRows": int(treated_mismatch.sum()),
        "neverTreatedRelativeTimeMismatchRows": int(never_treated_mismatch.sum()),
        "sentinelOnTreatedRows": int(sentinel_on_treated.sum()),
        "sentinelRows": int(np.isneginf(relative_time).sum()),
    }
    return diagnostics
