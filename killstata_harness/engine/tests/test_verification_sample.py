"""独立复算样本封包的纯合成来源；不证明数学或研究正确性。"""
from copy import deepcopy
from datetime import date, datetime, time, timezone, timedelta
import hashlib
import importlib
import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.data_changes import _preview_hash, _preview_state, fingerprint_frame
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage
from killstata_econometrics_engine.managed_fit import _specification
from killstata_econometrics_engine.research_identity import make_read_identity
from test_result_schema import v2
from test_managed_fit import specification


def digest(raw): return hashlib.sha256(raw).hexdigest()
def file_bytes(value): return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode()

def fixture(frame=None, spec=None):
    spec = specification() if spec is None else deepcopy(spec)
    identity = make_read_identity("a" * 64, {"format": "csv"}, range(1, 7))
    if frame is None:
        frame = pd.DataFrame({"y": [1., np.nan, 3., 4., 5., 6.], "unused": ["001", "b", "c", "d", "e", "f"],
                              "x": pd.Series([2**53+1, 3, 5, 7, 9, 11], dtype="Int64"),
                              "z": pd.Series([-0.0, 0.25, 1., 2., 3., 4.], dtype="Float64"),
                              "row_id": pd.Series(identity["row_ids"], dtype="string")})
    components = [("row_id", "table", identity["namespace"])]
    reads = [{"name": "table", "inputName": "public.csv", "receipt": {"sha256": "a"*64, "rowIdentity": {"namespace": identity["namespace"], "readSha256": identity["read_sha256"]}}}]
    prepared = {"data": frame, "components": components, "reads": reads, "steps": []}
    state = _preview_state(frame, components)
    preview = {"schema": "killstata_data_change_preview", "version": 1, "status": "ready", "algorithmVersion": 1,
               "plan": deepcopy(spec["execution"]), "planHash": _preview_hash("plan",spec["execution"]), "implementation": {"algorithm": "managed_data_preview", "algorithmVersion": 1, "pandas": pd.__version__, "numpy": np.__version__},
               "reads": [{**reads[0], "state": state}], "steps": [], "final": state, "error": None}
    positions = [0, 2, 3, 4, 5]
    selected = frame.iloc[positions]
    mapping = [[value] for value in frame.row_id]
    roles, model = _specification(spec)
    originals = list(dict.fromkeys([roles["dependent"], *roles["explanatory"], *roles["controls"], *roles["fixedEffects"], *roles["clusterBy"], "row_id"]))
    column_map = [{"original": c, "internal": f"ksv{i}"} for i,c in enumerate(originals)]
    names = [*(["Intercept"] if not roles["fixedEffects"] and model["intercept"] else []), "ksv1", "ksv2"]
    term_map = [{"term": n, "column": None if n == "Intercept" else originals[int(n[3:])]} for n in names]
    record = v2(); n=len(names)
    record.update(library="pyfixest", library_version="0.60.0", model_class="Feols", dependent="y", nobs=5,
                  spec=json.dumps({k: spec[k] for k in ("dependent","explanatory","controls","fixedEffects","clusterBy")}, ensure_ascii=False), fixed_effects=list(roles["fixedEffects"]))
    record["coefficients"]={"names": ["Intercept" if t["column"] is None else json.dumps(t["column"],ensure_ascii=False) for t in term_map],
                            **{k: ([.1]*n if k=="std_error" else [.01]*n if k=="p" else [1.]*n) for k in ("estimate","std_error","t","p","ci_low","ci_high")}}
    record["vcov"]={"names":record["coefficients"]["names"].copy(),"matrix":np.eye(n).tolist(),"type":"iid","detail":None}
    record["clusters"]={"variables":list(roles["clusterBy"]),"counts":{c: int(selected[c].nunique()) for c in roles["clusterBy"]},"note":None}
    record["sample"]={"nobs":5,"used_rows":5,"mask":[True,False,True,True,True,True],"mask_note":None,"index":None}
    actual=fingerprint_lineage(selected,components=components)
    record["identity"]={"run_id":"11111111-1111-4111-8111-111111111111","spec_id":"1"*16,"spec_revision":1,
                        "inputs":[{"source_ref":"table","content_sha256":"a"*64,"read_sha256":identity["read_sha256"]}],"code_sha256":"b"*64}
    record["analysis_sample"]={"count":5,"identity_columns":["row_id"],"ordered_hash":actual["ordered_hash"],"set_hash":actual["set_hash"],"source_refs":["table"],"derivation_refs":["run.observed.json"],"alignment":"unknown","reason":"synthetic observed rows"}
    fit={"schema":"killstata_managed_fit_observations","version":1,"library":"pyfixest","library_version":"0.60.0","entrypoint":"fit_managed_feols",
         "input":fingerprint_lineage(frame,components=components),"expected":actual,"actual":actual,"input_mapping":mapping,"used_mapping":[mapping[i] for i in positions],
         "expected_positions":positions,"used_positions":positions,"dropped_positions":[1],"column_map":column_map,"term_map":term_map,"dropped_terms":[],"has_intercept":"Intercept" in names,
         "parameters":{**roles,"model":model},"physical_count":5,"statistical_nobs":5,"inference":record["inference"],"extracted":{}}
    raw=file_bytes(record)
    observations={"schema":"killstata_managed_execution_observations","version":2,"workspaceId":"22222222-2222-4222-8222-222222222222","threadId":"33333333-3333-4333-8333-333333333333","turnId":"real-turn",
                  "runId":record["identity"]["run_id"],"specId":"1"*16,"specRevision":1,"codeSHA256":"b"*64,"reads":reads,"steps":[],"fit":fit,
                  "result":{"path":"model.result.json","sha256":digest(raw),"bytes":len(raw)},"preview":{"path":"data.preview.observed.json","sha256":digest(file_bytes(preview)),"bytes":len(file_bytes(preview))}}
    return prepared,preview,observations,raw,spec


class VerificationSampleTests(unittest.TestCase):
    def api(self):
        name="killstata_econometrics_engine.verification_sample"
        self.assertIsNotNone(importlib.util.find_spec(name),"verification sample codec missing")
        return importlib.import_module(name)
    def freeze(self, f=None):
        f=fixture() if f is None else f
        return self.api().freeze_verification_sample(*f)
    def read(self, raw, result):
        return self.api().read_verification_sample(raw,result,expected_sha256=digest(raw))
    def test_complete_roundtrip_preserves_frame_types_bits_and_original_inputs(self):
        f=fixture(); before=f[0]["data"].copy(deep=True); original=deepcopy(f[1:3]); raw=self.freeze(f)
        frame,meta=self.read(raw,f[3]); selected=before.iloc[[0,2,3,4,5]][["y","x","z","row_id"]].reset_index(drop=True)
        pd.testing.assert_frame_equal(frame,selected,check_exact=True)
        self.assertEqual(frame.x.iloc[0],2**53+1);self.assertEqual(struct.pack('>d',float(frame.z.iloc[0])),struct.pack('>d',-0.0))
        self.assertEqual(meta["spec"],f[4]);self.assertEqual(meta["source"]["resultSHA256"],digest(f[3]));self.assertEqual(meta["source"]["specSHA256"],digest(meta["specDocument"].encode()))
        self.assertEqual(meta["sampleProof"],fingerprint_frame(frame,components=f[0]["components"]))
        pd.testing.assert_frame_equal(f[0]["data"],before);self.assertEqual(f[1:3],original); self.assertNotIn('unused',frame)
    def test_same_n_wrong_frame_values_dtypes_or_order_are_rejected(self):
        for kind in ("nonmodel_value","dtype","reorder","role_value"):
            f=fixture()
            if kind=="nonmodel_value":f[0]["data"].loc[0,"unused"]="changed"
            elif kind=="dtype":f[0]["data"]["x"]=f[0]["data"].x.astype('float64')
            elif kind=="reorder":f[0]["data"]=f[0]["data"].iloc[::-1].reset_index(drop=True)
            else:f[0]["data"].loc[0,"y"]=999
            with self.subTest(kind=kind),self.assertRaises(EngineError):self.freeze(f)
    def test_positions_mapping_lineage_and_sample_identity_must_all_match(self):
        for kind in ("duplicate","bool","outside","mapping","input_mapping","lineage","sample_hash","sample_count","expected_positions"):
            f=fixture();fit=f[2]["fit"]
            if kind=="duplicate":fit["used_positions"]=[0,0,3,4,5]
            elif kind=="bool":fit["used_positions"]=[False,2,3,4,5]
            elif kind=="outside":fit["used_positions"]=[0,2,3,4,6]
            elif kind=="mapping":fit["used_mapping"][0]=["row:v2:"+'f'*64+":1"]
            elif kind=="input_mapping":fit["input_mapping"][0]=[None]
            elif kind=="lineage":fit["actual"]={**fit["actual"],"ordered_hash":'f'*64}
            elif kind=="expected_positions":fit["expected_positions"]=[5,4,3,2,0]
            else:
                rec=json.loads(f[3]);rec['analysis_sample']["ordered_hash" if kind=="sample_hash" else "count"]='f'*64 if kind=="sample_hash" else 4
                raw=file_bytes(rec);f=(*f[:3],raw,f[4]);f[2]['result'].update(sha256=digest(raw),bytes=len(raw))
            with self.subTest(kind=kind),self.assertRaises(EngineError):self.freeze(f)
    def test_source_result_preview_roles_and_term_mapping_are_bound(self):
        for kind in ("result_bytes","preview_sha","result_identity","spec","term","column_map","unsupported_engine","source_id"):
            f=fixture()
            if kind=="result_bytes":f=(*f[:3],f[3]+b' ',f[4])
            elif kind=="preview_sha":f[2]['preview']['sha256']='f'*64
            elif kind=="result_identity":f[2]['runId']='44444444-4444-4444-8444-444444444444'
            elif kind=="spec":f[4]['controls']=[]
            elif kind=="term":f[2]['fit']['term_map'][1]['column']='z'
            elif kind=="column_map":f[2]['fit']['column_map'][1]['internal']='ksv77'
            elif kind=="unsupported_engine":f[4]['execution']['model']['engine']='eval:anything'
            else:f[2]['workspaceId']='../../foreign'
            with self.subTest(kind=kind),self.assertRaises(EngineError):self.freeze(f)
    def test_decoder_rejects_shape_codec_forgery_even_with_recomputed_input_sha(self):
        f=fixture();raw=self.freeze(f);base=json.loads(raw)
        for kind in ('extra','tag','dtype','float_bits','int_text','proof','term','document','spec_sha','result_sha','unknown_version','roles','duplicate_column'):
            p=deepcopy(base)
            if kind=='extra':p['passed']=True
            elif kind=='tag':p['columns'][0]['values'][0]=['pickle','payload']
            elif kind=='dtype':p['columns'][0]['dtype']='object[arbitrary]'
            elif kind=='float_bits':p['columns'][0]['values'][0]=['float64','finite','0000']
            elif kind=='int_text':p['columns'][1]['values'][0]=['int64','01']
            elif kind=='proof':p['sampleProof']['contentHash']='f'*64
            elif kind=='term':p['fit']['term_map'][1]['column']='z'
            elif kind=='document':p['specDocument']='{}'
            elif kind=='spec_sha':p['source']['specSHA256']='f'*64
            elif kind=='result_sha':p['source']['resultSHA256']='f'*64
            elif kind=='unknown_version':p['version']=True
            elif kind=='roles':p['spec']['dependent']='unused'
            else:p['columns'].append(deepcopy(p['columns'][0]))
            with self.subTest(kind=kind),self.assertRaises(EngineError):self.read(file_bytes(p),f[3])
        for value in (b'\xff',b'{',b'[]',b'{"schema":1,"schema":2}',b'{"n":NaN}'):
            with self.subTest(raw=value),self.assertRaises(EngineError):self.read(value,f[3])
        with self.assertRaises(EngineError):self.api().read_verification_sample(raw,f[3],expected_sha256='f'*64)
        for value in (bytearray(raw),None,{},raw.decode()):
            with self.subTest(kind=type(value).__name__),self.assertRaises(EngineError):self.api().read_verification_sample(value,f[3],expected_sha256=digest(raw))
    def test_no_io_or_fit_is_used_by_freeze_or_decoder(self):
        f=fixture();api=self.api()
        with patch('builtins.open',side_effect=AssertionError('pure codec cannot open')),patch('killstata_econometrics_engine.managed_fit.fit_managed_feols',side_effect=AssertionError('sample codec cannot fit')):
            raw=api.freeze_verification_sample(*f);self.read(raw,f[3])
    def test_strict_versions_and_prepared_proof_reject_extra_or_incoherent_fields(self):
        for kind in ('preview_version','fit_version','preview_plan_hash','preview_extra'):
            f=fixture()
            if kind=='preview_version':f[1]['version']=True
            elif kind=='fit_version':f[2]['fit']['version']=True
            elif kind=='preview_plan_hash':f[1]['planHash']='f'*64
            else:f[1]['passed']=True
            f[2]['preview'].update(sha256=digest(file_bytes(f[1])),bytes=len(file_bytes(f[1])))
            with self.subTest(kind=kind),self.assertRaises(EngineError):self.freeze(f)
        f=fixture();packet=json.loads(self.freeze(f))
        for kind in ('extra','version','hash','lineage_rows','duplicate_column','missing_column','lineage_components'):
            value=deepcopy(packet);proof=value['preparedProof']
            if kind=='extra':proof['passed']=True
            elif kind=='version':proof['version']=True
            elif kind=='hash':proof['contentHash']='not-a-hash'
            elif kind=='lineage_rows':proof['lineage']['physical_count']=999
            elif kind=='duplicate_column':proof['columns'].append(deepcopy(proof['columns'][0]))
            elif kind=='missing_column':proof['columns']=[c for c in proof['columns'] if c['name']!='x']
            else:proof['lineage']['components'][0]['namespace']='f'*64
            with self.subTest(kind=kind),self.assertRaises(EngineError):self.read(file_bytes(value),f[3])
    def test_nonfinite_models_and_missing_selected_rows_are_rejected(self):
        for value in (np.inf,-np.inf,np.nan):
            f=fixture();f[0]['data'].loc[0,'y']=value
            f[1]['final']=_preview_state(f[0]['data'],f[0]['components']);f[1]['reads'][0]['state']=f[1]['final'];f[2]['preview'].update(sha256=digest(file_bytes(f[1])),bytes=len(file_bytes(f[1])))
            with self.subTest(value=value),self.assertRaises(EngineError):self.freeze(f)
    def test_byte_and_allocation_limits_and_timezone_paths_reject_before_dataframe_build(self):
        f=fixture();api=self.api();base=json.loads(self.freeze(f))
        for dtype in ('datetime64[ns, /etc/passwd]','datetime64[ns, ../other]','datetime64[ns, Etc/../UTC]'):
            packet=deepcopy(base);packet['columns'][0]['dtype']=dtype
            with self.subTest(dtype=dtype),patch('pandas.Series',side_effect=AssertionError('invalid dtype reached pandas')),self.assertRaises(EngineError):
                self.read(file_bytes(packet),f[3])
        raw=b' '*(api.MAX_SAMPLE_BYTES+1)
        with patch.object(api.json,'loads',side_effect=AssertionError('oversize parsed')),self.assertRaises(EngineError):
            self.read(raw,f[3])
        packet=deepcopy(base);packet['fit']['physical_count']=2**53-1
        with patch('pandas.DataFrame',side_effect=AssertionError('invalid count allocated')),self.assertRaises(EngineError):
            self.read(file_bytes(packet),f[3])
    def test_supported_factor_dates_and_text_preserve_exact_tags(self):
        for values in ([date(2024,1,1)]*6,[datetime(2024,1,1,tzinfo=timezone(timedelta(hours=8)))]*6,[time(12,1,2)]*6,
                       pd.date_range('2024-01-01',periods=6,tz=ZoneInfo('Asia/Shanghai'))):
            f=fixture();frame=f[0]['data'].copy();frame['group']=pd.Series(values)
            spec=specification(fixed=True);f=fixture(frame,spec);raw=self.freeze(f);decoded,_=self.read(raw,f[3])
            pd.testing.assert_series_equal(decoded['group'],frame.iloc[[0,2,3,4,5]]['group'].reset_index(drop=True),check_exact=True)

    def test_unit_step_recomputes_units_and_rejects_tampered_units(self):
        from killstata_econometrics_engine.data_changes import prepare_managed_data_with_preview
        from killstata_econometrics_engine.managed_fit import fit_managed_feols
        from killstata_econometrics_engine.result_schema import validate_result_record
        from killstata_econometrics_engine.save_result import save_result

        spec=specification(fixed=False)
        spec["execution"]["steps"]=[{"kind":"unit","input":"table","output":"u","column":"x","factor":0.01,"from":"分","to":"元"}]
        spec["execution"]["data"]="u"
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp=Path(raw_tmp).resolve()
            root=tmp/"22222222-2222-4222-8222-222222222222"/"inputs/.ks-managed"/"11111111-1111-4111-8111-111111111111"
            (root/"inputs").mkdir(parents=True)
            csv=b"y,unused,x,z\n1,a,100,0\n,b,200,0.25\n3,c,300,2\n4,d,400,0\n5,e,500,1\n6,f,600,3\n"
            (root/"inputs/public.csv").write_bytes(csv)
            manifest={"schema":"killstata_managed_inputs","version":1,"status":"prepared","workspaceId":"22222222-2222-4222-8222-222222222222",
                      "workspaceRoot":str(root.parents[2]),"runId":"11111111-1111-4111-8111-111111111111",
                      "reads":spec["execution"]["reads"],
                      "inputs":[{"inputName":"public.csv","sha256":digest(csv),"bytes":len(csv),"confirmation":None,"effectiveReadSHA256":None}]}
            (root/"manifest.json").write_bytes(file_bytes(manifest))
            prepared,preview=prepare_managed_data_with_preview(root/"manifest.json",spec["execution"])
            self.assertIsNotNone(prepared, preview.get("error"))
            self.assertEqual(preview["final"]["statistics"]["units"],{"status":"changed","count":6,"keys":["x"]})
            model,fit_obs=fit_managed_feols(prepared["data"],spec=spec,components=prepared["components"])
            record=save_result(model,tmp/"native.result.json",csv_table=False)
            columns={item["internal"]:item["original"] for item in fit_obs["column_map"]}
            terms={item["term"]:json.dumps(item["column"],ensure_ascii=False) if item["column"] is not None else "Intercept" for item in fit_obs["term_map"]}
            record["dependent"]=columns[record["dependent"]]
            record["spec"]=json.dumps({key:spec[key] for key in ("dependent","explanatory","controls","fixedEffects","clusterBy")},ensure_ascii=False)
            for name in ("coefficients","vcov"):
                record[name]["names"]=[terms[n] for n in record[name]["names"]]
            record["fixed_effects"]=[columns[n] for n in record["fixed_effects"]]
            record["clusters"]["variables"]=[columns[n] for n in record["clusters"]["variables"]]
            record["clusters"]["counts"]={columns[n]:cnt for n,cnt in record["clusters"]["counts"].items()}
            record["identity"]={"run_id":"11111111-1111-4111-8111-111111111111","spec_id":"1"*16,"spec_revision":1,
                                "inputs":[{"source_ref":r["name"],"content_sha256":r["receipt"]["sha256"],"read_sha256":r["receipt"]["rowIdentity"]["readSha256"]} for r in prepared["reads"]],
                                "code_sha256":"b"*64}
            record["analysis_sample"]={"count":fit_obs["physical_count"],"identity_columns":[c[0] for c in prepared["components"]],
                                       "ordered_hash":fit_obs["actual"]["ordered_hash"],"set_hash":fit_obs["actual"]["set_hash"],
                                       "source_refs":list(dict.fromkeys(c[1] for c in prepared["components"])),"derivation_refs":["run.observed.json"],
                                       "alignment":"unknown","reason":"unit test"}
            validate_result_record(record)
            raw_res=file_bytes(record)
            obs={"schema":"killstata_managed_execution_observations","version":2,"workspaceId":"22222222-2222-4222-8222-222222222222",
                 "threadId":"33333333-3333-4333-8333-333333333333","turnId":"real-turn","runId":"11111111-1111-4111-8111-111111111111",
                 "specId":"1"*16,"specRevision":1,"codeSHA256":"b"*64,"reads":prepared["reads"],"steps":prepared["steps"],
                 "fit":fit_obs,"result":{"path":"model.result.json","sha256":digest(raw_res),"bytes":len(raw_res)},
                 "preview":{"path":"data.preview.observed.json","sha256":digest(file_bytes(preview)),"bytes":len(file_bytes(preview))}}
            raw_sample=self.freeze((prepared,preview,obs,raw_res,spec))
            decoded,meta=self.read(raw_sample,raw_res)
            self.assertEqual(len(decoded),5)
            self.assertEqual(meta["preparedProof"],preview["final"]["proof"])

            tampered_preview=deepcopy(preview)
            tampered_preview["final"]["statistics"]["units"]["count"]=999
            tampered_obs=deepcopy(obs)
            tampered_obs["preview"].update(sha256=digest(file_bytes(tampered_preview)),bytes=len(file_bytes(tampered_preview)))
            with self.assertRaises(EngineError):
                self.freeze((prepared,tampered_preview,tampered_obs,raw_res,spec))

if __name__=='__main__':unittest.main()
