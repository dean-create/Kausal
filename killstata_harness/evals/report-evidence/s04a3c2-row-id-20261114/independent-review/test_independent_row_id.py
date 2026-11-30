"""Independent review probes, retained outside the frozen candidate source tree."""
from contextlib import ExitStack
import hashlib
from importlib import metadata
import json
from pathlib import Path
import sys
from unittest.mock import patch

import pandas as pd
import pytest

from killstata_econometrics_engine import tables, research_identity as identity
from killstata_econometrics_engine.errors import EngineError


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    inputs = tmp_path / "inputs"; inputs.mkdir()
    outputs = tmp_path / "outputs"; outputs.mkdir(); monkeypatch.chdir(outputs)
    source = inputs / "review.csv"
    source.write_text('x,note\nlabel_x,label_note\n01,"a\nb"\n\nNA, \n3,last\nNote: footer\n')
    return source, outputs


def read(source, **options):
    return tables.read_table(source, header_rows=2, name_row=1, footer_rows=1, verbose=False, **options)


def files(directory):
    return {p.name: p.read_bytes() for p in directory.iterdir()} if directory.exists() else {}


def test_manual_hash_positions_and_unchanged_source_frame(workspace):
    source, outputs = workspace
    plain = read(source, cache=False)
    frame = read(source, row_id_column=" 身份 ")
    receipt = frame.attrs["read_receipt"]
    spec = {"schema": "killstata_effective_read_spec", "version": 1, "format": "csv", "sheet": None,
            "headerRows": 2, "nameRow": 1, "namesMode": "row", "footerRows": 1,
            "textColumnIndexes": [], "naMarkers": sorted(set(tables.NA_MARKERS)),
            "encoding": "utf-8-sig", "delimiter": ",", "sourcePositionBase": 1,
            "sourcePositionUnit": "csv_record", "mergedHeaderAvailable": True,
            "rules": {"rawCells": "typed-cells-v1", "names": "header-names-v1",
                      "conversion": "table-conversion-v1", "emptyRows": "raw-empty-kind-only-v1"},
            "versions": {name: metadata.version(name) for name in ("pandas", "openpyxl", "xlrd", "pyarrow")},
            "pythonVersion": sys.version.split()[0]}
    assert receipt["effectiveReadSpec"] == spec
    assert receipt["sourcePositions"] == [3, 5, 6]
    source_sha = hashlib.sha256(source.read_bytes()).hexdigest()
    canonical = json.dumps(spec, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    read_sha = hashlib.sha256(b"KillStata.read-spec.v1\0" + len(canonical).to_bytes(8, "big") + canonical).hexdigest()
    namespace = hashlib.sha256(b"KillStata.read-namespace.v1\0" + bytes.fromhex(source_sha) + bytes.fromhex(read_sha)).hexdigest()
    assert receipt["sha256"] == source_sha
    assert frame[" 身份 "].tolist() == [f"row:v2:{namespace}:{position}" for position in (3, 5, 6)]
    assert frame[" 身份 "].dtype == pd.StringDtype()
    assert receipt["rowIdentity"] == {"version": 2, "column": " 身份 ", "namespace": namespace,
                                       "readSha256": read_sha, "evidence": "declared"}
    assert (receipt["rows"], receipt["cols"]) == (3, 2)
    assert list(frame.columns) == ["x", "note", " 身份 "]
    pd.testing.assert_frame_equal(frame.drop(columns=" 身份 "), plain)
    assert not (outputs / ".ks-cache").exists()


def test_complete_poisoned_cache_is_bypassed_without_any_cache_io(workspace):
    source, outputs = workspace
    read(source)
    cache = outputs / ".ks-cache"; receipt_path = next(cache.glob("*.json"))
    envelope = json.loads(receipt_path.read_text())
    envelope["receipt"]["sourcePositions"] = [30, 50, 60]
    receipt_path.write_text(json.dumps(envelope))
    pd.DataFrame({"x": pd.Series(["forged"] * 3, dtype="string"),
                  "note": pd.Series(["forged"] * 3, dtype="string")}).to_parquet(receipt_path.with_suffix(".parquet"), index=False)
    hot = read(source)
    assert hot.attrs["read_receipt"]["fromCache"] is True
    assert hot.x.tolist() == ["forged"] * 3
    before = files(cache); original = source.read_bytes(); real_open = Path.open
    def guarded_open(path, *args, **kwargs):
        assert ".ks-cache" not in path.parts, "opt-in accessed cache"
        return real_open(path, *args, **kwargs)
    for cache_flag in (True, False):
        with patch.object(Path, "open", guarded_open), \
             patch.object(pd, "read_parquet", side_effect=AssertionError("cache read")) as cache_read, \
             patch.object(pd.DataFrame, "to_parquet", side_effect=AssertionError("cache write")) as cache_write, \
             patch.object(tables, "_load", wraps=tables._load) as parse:
            frame = read(source, row_id_column="rid", cache=cache_flag)
        assert parse.call_count == 1
        assert frame.x.iloc[0] == "01" and pd.isna(frame.x.iloc[1]) and frame.x.iloc[2] == "3"
        assert [int(v.rsplit(":", 1)[1]) for v in frame.rid] == [3, 5, 6]
        assert frame.attrs["read_receipt"]["fromCache"] is False
        cache_read.assert_not_called(); cache_write.assert_not_called()
        assert files(cache) == before and source.read_bytes() == original
    again = read(source)
    assert list(again.columns) == ["x", "note"] and "rowIdentity" not in again.attrs["read_receipt"]


def test_bad_names_reject_before_other_inputs_and_exact_conflicts(workspace):
    source, outputs = workspace
    class ExplodingIterable:
        def __iter__(self):
            raise AssertionError("other input consumed before row_id validation")
    for name in (False, 37, [], "\t", "x\x7f", "\udfff", "你" * 85 + "ab"):
        with patch.object(tables, "_resolve", side_effect=AssertionError("resolved source")) as resolve, \
             patch.object(tables, "stable_source_copy", side_effect=AssertionError("copied source")) as snapshot:
            with pytest.raises(EngineError) as caught:
                tables.read_table(source, row_id_column=name, na_markers=ExplodingIterable())
        assert (caught.value.code, caught.value.field) == ("INVALID_ARGUMENT", "row_id_column")
        resolve.assert_not_called(); snapshot.assert_not_called()
    boundary = "你" * 85 + "a"
    assert read(source, row_id_column=boundary)[boundary].dtype == pd.StringDtype()
    for content in ("x,x\n1,2\n", "x,x\n"):
        source.write_text(content)
        with patch.object(identity, "make_read_identity", side_effect=AssertionError("identity issued on conflict")) as make:
            with pytest.raises(EngineError) as caught:
                tables.read_table(source, row_id_column="x_2", verbose=False)
        assert (caught.value.code, caught.value.field) == ("INVALID_ARGUMENT", "row_id_column")
        make.assert_not_called()
    assert not (outputs / ".ks-cache").exists()


def test_parse_helper_and_length_failures_preserve_error_and_cleanup(workspace):
    source, outputs = workspace; original = source.read_bytes(); real_load = tables._load
    for phase in ("parse", "helper", "length"):
        paths = []; failure = OSError("review failure " + phase)
        def load(path, **options):
            paths.append(Path(path)); assert Path(path).is_file() and Path(path).read_bytes() == original
            if phase == "parse": raise failure
            return real_load(path, **options)
        with ExitStack() as stack:
            stack.enter_context(patch.object(tables, "_load", side_effect=load))
            if phase == "helper": stack.enter_context(patch.object(identity, "make_read_identity", side_effect=failure))
            if phase == "length":
                stack.enter_context(patch.object(identity, "make_read_identity", return_value={"row_ids": []}))
            with pytest.raises(EngineError if phase == "length" else OSError) as caught:
                read(source, row_id_column="rid")
        if phase == "length": assert (caught.value.code, caught.value.field) == ("INVALID_ARGUMENT", "row_id_column")
        else: assert caught.value is failure
        assert paths and all(path != source and not path.exists() for path in paths)
        assert source.read_bytes() == original and not (outputs / ".ks-cache").exists()
