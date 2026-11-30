"""Read-only Trial readiness; approvals and product validation remain with callers."""
from pathlib import Path
import sys

try:
    # Both evals/evolve and the isolated .cache candidate have this trusted root.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "evals" / "evolve"))
    import evolution_governance as governance
    import evolution_offline as offline
    import evolution_records as records
    import evolution_trials as trials
    from mine_v2 import _json
except Exception:
    if __name__ == "__main__":
        sys.stderr.write("control_unavailable\n")
        raise SystemExit(1) from None
    raise

MAX_PIN = 16 * 1024
CLI_CODES = frozenset(("record_invalid", "record_path", "record_changed", "record_missing", "record_limit", "record_io",
                       "governance_changed", "governance_invalid", "governance_limit", "control_offline_unavailable",
                       "control_arguments", "control_input_limit"))


@records._guard
def assert_trial_current(root, pin):
    """Validate frozen history and its current governance without granting execution."""
    with records._reading(root) as reader:
        value = trials.read_trial(root, pin)
        records._frozen(reader, pin["path"], trials.MAX_TRIAL, pin["sha256"])
        directory = pin["path"].rsplit("/", 1)[0]
        sha = value["governance"]["sha256"]
        raw = records._frozen(reader, directory + "/objects/" + sha, records.MAX_SOURCE, sha)
        if value["kind"] == "candidate_comparison":
            offline.assert_offline_current(root, value["offlineCheck"], value["start"], value["candidate"])
        else:
            try:
                governance.assert_governance(root, _json(raw))
            except governance.GovernanceError as error:
                raise records.EvolutionRecordError(error.code) from None
        reader.current()
        return value


def main():
    try:
        records._need(len(sys.argv) == 2, "control_arguments")
        raw = sys.stdin.buffer.read(MAX_PIN + 1)
        records._need(len(raw) <= MAX_PIN, "control_input_limit")
        pin = records._pin(_json(raw))
        output = records._canonical(assert_trial_current(sys.argv[1], pin))
        sys.stdout.buffer.write(output)
        return 0
    except Exception as error:
        code = getattr(error, "code", None)
        sys.stderr.write((code if code in CLI_CODES else "control_invalid") + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
