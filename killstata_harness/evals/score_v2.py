"""冻结来源评分；Ref必须由受保护runner选定，摘要不授来源或科研认证。"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import importlib.machinery
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
from types import MappingProxyType, ModuleType
from typing import Any, Callable

SCORER_VERSION = '2.1.0'
SECTIONS = ('engineering', 'numerical', 'necessaryDecisions', 'delivery')
MISSING = object()
MAX_MANIFEST = 4 * 1024 * 1024
MAX_FACTS = 64 * 1024 * 1024
MAX_TOTAL = 300 * 1024 * 1024
MAX_SAFE = 2**53 - 1
MANAGED_CHECKS = tuple('frozen_input main_result private_completed_run workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs coefficient_matrix frozen_result_bytes full_result_record'.split())
ARCI_CHECKS = tuple('frozen_input main_result private_completed_run data_change_preview workspace_thread current_user_spec approval_binding result_roles fixed_code_and_reads effective_parameters physical_lineage statistical_nobs arci_numeric_result observed_environment frozen_result_bytes full_result_record'.split())


class ScoreSourceError(ValueError):
    """来源包不能完整、稳定地核验；没有live回退。"""


def _need(ok: bool, message: str) -> None:
    if not ok:
        raise ScoreSourceError(message)


def _same(a: Any, b: Any) -> bool:
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def _finite(v: Any) -> bool:
    try:
        return type(v) in (int, float) and math.isfinite(v)
    except OverflowError:
        return False


def _count(v: Any) -> bool:
    return type(v) is int and 0 <= v <= MAX_SAFE


def _hash(v: Any) -> bool:
    return isinstance(v, str) and re.fullmatch('[a-f0-9]{64}', v) is not None


def _fields(v: Any, names: str) -> bool:
    return type(v) is dict and set(v) == set(names.split())


def _text(v: Any) -> bool:
    return isinstance(v, str) and bool(v) and len(v.encode('utf-8')) <= 4096 and not any(ord(c) < 32 or ord(c) == 127 for c in v)


def _relative(v: Any) -> str:
    _need(_text(v) and not v.startswith('/') and not re.search(r'[\\:]', v) and all(p not in ('', '.', '..') for p in v.split('/')), 'invalid relative path')
    return v


def _tree(v: Any, depth: int = 0) -> None:
    _need(depth <= 100, 'JSON nesting limit')
    if type(v) in (int, float):
        _need(_finite(v), 'nonfinite JSON number')
    elif isinstance(v, str):
        v.encode('utf-8', errors='strict')
    elif isinstance(v, list):
        for item in v: _tree(item, depth + 1)
    elif isinstance(v, dict):
        for k, item in v.items():
            _need(isinstance(k, str), 'invalid JSON key'); _tree(k, depth + 1); _tree(item, depth + 1)
    else:
        _need(v is None or type(v) is bool, 'not a JSON value')


def _json(raw: bytes) -> Any:
    def pairs(entries):
        out = {}
        for k, v in entries:
            _need(k not in out, 'duplicate JSON key'); out[k] = v
        return out
    try:
        value = json.loads(raw.decode('utf-8', errors='strict'), object_pairs_hook=pairs,
                           parse_constant=lambda _: (_ for _ in ()).throw(ScoreSourceError('nonfinite JSON constant')))
        _tree(value)
        return value
    except (UnicodeError, json.JSONDecodeError, RecursionError, OverflowError) as error:
        raise ScoreSourceError('invalid bounded UTF-8 JSON') from error


def _directory_stamp(s):
    return (s.st_dev, s.st_ino, s.st_mode)


def _stamp(s):
    return (s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


@contextmanager
def _directories(start: int, parts: list[str]):
    opened = []
    current = start
    try:
        for part in parts:
            before = os.stat(part, dir_fd=current, follow_symlinks=False)
            _need(stat.S_ISDIR(before.st_mode), 'directory is not regular or is a symlink')
            fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
            opened.append((current, part, fd, before))
            _need(_directory_stamp(before) == _directory_stamp(os.fstat(fd)), 'directory changed during open')
            current = fd
        yield current
        for parent, part, fd, before in opened:
            _need(_directory_stamp(before) == _directory_stamp(os.fstat(fd)) == _directory_stamp(os.stat(part, dir_fd=parent, follow_symlinks=False)), 'directory changed during load')
    finally:
        for _, _, fd, _ in reversed(opened): os.close(fd)


@contextmanager
def _absolute_directory(directory: str):
    _need(_text(directory) and directory.startswith('/') and os.path.normpath(directory) == directory, 'directory must be canonical absolute path')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        with _directories(fd, directory.split('/')[1:] if directory != '/' else []) as current:
            yield current
    finally:
        os.close(fd)


def _read_at(root: int, relative: str, maximum: int, pin: dict | None = None) -> bytes:
    parts = _relative(relative).split('/')
    with _directories(root, parts[:-1]) as parent:
        before = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
        _need(stat.S_ISREG(before.st_mode) and _count(before.st_size) and before.st_size <= maximum, 'file type or size rejected')
        if pin is not None:
            _need(type(pin) is dict and _hash(pin.get('sha256')) and _count(pin.get('bytes')) and pin['bytes'] == before.st_size, 'file byte pin mismatch')
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            _need(_stamp(before) == _stamp(os.fstat(fd)), 'file changed during open')
            chunks, total = [], 0
            while True:
                chunk = os.read(fd, min(65536, before.st_size - total + 1))
                if not chunk: break
                total += len(chunk); _need(total <= before.st_size and total <= maximum, 'file grew during read'); chunks.append(chunk)
            _need(total == before.st_size and _stamp(before) == _stamp(os.fstat(fd)) == _stamp(os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)), 'file changed during read')
            raw = b''.join(chunks)
            if pin is not None: _need(hashlib.sha256(raw).hexdigest() == pin['sha256'], 'file SHA256 pin mismatch')
            return raw
        finally:
            os.close(fd)


def _stable_file(file: Path, maximum: int) -> bytes:
    # 实现依赖和CLI配置也使用同一FD，路径由受保护runner环境提供。
    with _absolute_directory(str(file.parent)) as directory:
        return _read_at(directory, file.name, maximum)


def _schema_validator(task_kind='ols_fe') -> tuple[Callable, dict]:
    # 单独加载纯stdlib校验器；不运行引擎__init__或导入科学计算库。
    candidates = [str(Path(__file__).absolute().parents[1] / 'engine' / 'src'), *sys.path]
    package = importlib.machinery.PathFinder.find_spec('killstata_econometrics_engine', candidates)
    _need(package is not None and bool(package.submodule_search_locations), 'result_schema dependency unavailable')
    root = Path(next(iter(package.submodule_search_locations))).absolute()
    raw_errors = _stable_file(root/'errors.py', MAX_MANIFEST)
    leaf = 'ar_f_result' if task_kind == 'arci' else 'result_schema'
    raw_schema = _stable_file(root/(leaf+'.py'), MAX_MANIFEST)
    digest = hashlib.sha256(raw_schema).hexdigest(); name = '_killstata_score_schema_' + hashlib.sha256(raw_schema + raw_errors).hexdigest()
    if name + '.' + leaf not in sys.modules:
        parent = ModuleType(name); parent.__path__ = [str(root)]; sys.modules[name] = parent
        for part, raw in [('errors', raw_errors), (leaf, raw_schema)]:
            module = ModuleType(name + '.' + part); module.__package__ = name; module.__file__ = str(root/(part+'.py'))
            sys.modules[module.__name__] = module
            exec(compile(raw, module.__file__, 'exec'), module.__dict__)
    if task_kind == 'arci':
        return sys.modules[name+'.'+leaf].validate_ar_f_result, {'arFResultSchemaSHA256': digest, 'arFResultErrorsSHA256': hashlib.sha256(raw_errors).hexdigest()}
    return sys.modules[name+'.'+leaf].validate_result_record, {'resultSchemaSHA256': digest, 'resultErrorsSHA256': hashlib.sha256(raw_errors).hexdigest()}


def _freeze(v: Any) -> Any:
    if isinstance(v, dict): return MappingProxyType({k: _freeze(x) for k, x in v.items()})
    if isinstance(v, list): return tuple(_freeze(x) for x in v)
    return v


def _thaw(v: Any) -> Any:
    if isinstance(v, MappingProxyType): return {k: _thaw(x) for k, x in v.items()}
    if isinstance(v, tuple): return [_thaw(x) for x in v]
    return v


@dataclass(frozen=True)
class LoadedScoreSource:
    view: Any
    source_hashes: Any
    scorer_pins: Any
    validate_result: Callable


def source_view(source: LoadedScoreSource) -> dict:
    if not isinstance(source, LoadedScoreSource): raise TypeError('load_score_source(ref) is required')
    view = _thaw(source.view)
    run = view['facts'].get('run') or {}
    spec = run.get('spec') or {}
    semantic = {'roles': {k: spec[k] for k in ('dependent', 'explanatory', 'controls', 'fixedEffects', 'clusterBy') if k in spec}}
    plan = spec.get('execution')
    try:
        aliases, reads, steps = {}, [], []
        if not isinstance(plan, dict) or not isinstance(plan.get('reads'), list): raise ValueError('missing plan')
        for read in plan['reads']:
            if not _fields(read, 'name inputName') or not _text(read['name']) or not _text(read['inputName']) or read['name'] in aliases: raise ValueError('invalid read alias')
            aliases[read['name']] = 'input:'+read['inputName']; reads.append({'inputName': read['inputName']})
        for i, step in enumerate(plan['steps']):
            if not isinstance(step, dict) or step.get('kind') not in ('merge', 'filter', 'winsor', 'unit') or not _text(step.get('output')) or step['output'] in aliases: raise ValueError('invalid step')
            canonical = {k: v for k, v in step.items() if k != 'output'}
            for key in ('left', 'right') if step['kind'] == 'merge' else ('input',): canonical[key] = aliases[step[key]]
            steps.append(canonical); aliases[step['output']] = 'step:'+str(i)
        semantic['plan'] = {'reads': sorted(reads, key=lambda r: r['inputName']), 'steps': steps, 'data': aliases[plan['data']], 'model': plan['model']}
        names = {r['name']: r['inputName'] for r in plan['reads']}
        if view['selection']['taskKind'] == 'arci':
            inputs = [{'source_ref': item['name'], 'content_sha256': item['receipt']['sha256'], 'read_sha256': item['receipt']['rowIdentity']['readSha256']}
                      for item in run['observations']['reads']]
            if len(inputs) != len(names) or {item['source_ref'] for item in inputs} != set(names): raise ValueError('missing actual read')
            if any(not _hash(item['content_sha256']) or not _hash(item['read_sha256']) for item in inputs): raise ValueError('missing read identity')
        else: inputs = view['main']['identity']['inputs']
        semantic['inputs'] = sorted([{'inputName': names[v['source_ref']], 'content_sha256': v['content_sha256'], 'read_sha256': v['read_sha256']} for v in inputs], key=lambda r: (r['inputName'], str(r['read_sha256'])))
    except (KeyError, TypeError, ValueError):
        semantic.pop('plan', None); semantic.pop('inputs', None)
    view['semantic'] = semantic
    return view


def _selection(v: Any) -> None:
    _need(_fields(v, 'workspaceId threadId deliveryId caseId role rep experimentManifestSHA256 taskKind'), 'invalid selection fields')
    _need(all(_text(v[k]) for k in ('workspaceId', 'threadId', 'deliveryId', 'caseId', 'role')), 'invalid selection identity')
    _need(_count(v['rep']) and v['rep'] > 0 and _hash(v['experimentManifestSHA256']) and v['taskKind'] in ('describe', 'ols_fe', 'arci'), 'invalid selection rep/hash/taskKind')


def load_score_source(ref: dict) -> LoadedScoreSource:
    """核验runner外部选定Ref；不从source自身字段推导可信权限。"""
    try:
        _tree(ref)
        _need(_fields(ref, 'schema version directory selection descriptor') and ref['schema'] == 'killstata_score_v2_ref' and type(ref['version']) is int and ref['version'] == 1, 'unsupported source Ref')
        _selection(ref['selection']); _need(_fields(ref['descriptor'], 'sha256 bytes'), 'invalid descriptor pin')
        with _absolute_directory(ref['directory']) as root:
            raw = _read_at(root, 'source.json', MAX_MANIFEST, ref['descriptor']); descriptor = _json(raw)
            _need(_fields(descriptor, 'schema version selection manifest facts files mainResult') and descriptor['schema'] == 'killstata_score_v2_source' and type(descriptor['version']) is int and descriptor['version'] == 1, 'invalid source descriptor')
            _selection(descriptor['selection']); _need(_same(descriptor['selection'], ref['selection']), 'source selection differs from selected Ref')
            docs, hashes = {}, {'descriptor': dict(ref['descriptor'])}
            for name, maximum in [('manifest', MAX_MANIFEST), ('facts', MAX_FACTS)]:
                pin = descriptor[name]
                _need(_fields(pin, 'path sha256 bytes') and pin['path'] == name+'.json', 'invalid '+name+' pin')
                docs[name] = _json(_read_at(root, pin['path'], maximum, pin)); hashes[name] = dict(pin)
            manifest, facts = docs['manifest'], docs['facts']
            _need(type(manifest) is dict and manifest.get('id') == ref['selection']['deliveryId'] and manifest.get('threadId') == ref['selection']['threadId'], 'manifest owner differs from selection')
            _need(_fields(facts, 'schema version taskKind managed run behavior') and facts['schema'] == 'killstata_score_v2_facts' and type(facts['version']) is int and facts['version'] == 1 and facts['taskKind'] == ref['selection']['taskKind'], 'invalid facts schema/task')
            for name in ('managed', 'run', 'behavior'): _need(facts[name] is None or type(facts[name]) is dict, 'invalid facts projection')
            entries = descriptor['files']; _need(isinstance(entries, list) and 0 < len(entries) <= 100, 'invalid source files count')
            frozen = manifest.get('files'); _need(isinstance(frozen, list) and len(frozen) == len(entries), 'manifest files differ')
            artifacts, file_hashes, seen, total = {}, [], set(), 0
            for i, entry in enumerate(entries):
                _need(_fields(entry, 'path sha256 bytes role'), 'invalid file descriptor')
                rel = _relative(entry['path']); _need(rel not in seen and entry['role'] in ('result', 'code'), 'duplicate file or invalid role'); seen.add(rel)
                item = frozen[i]
                _need(_fields(item, 'path sha256 size role') and _same(item, {'path': rel, 'sha256': entry['sha256'], 'size': entry['bytes'], 'role': entry['role']}), 'manifest/file descriptor disagreement')
                _need(_count(entry['bytes']) and entry['bytes'] <= MAX_TOTAL-total, 'source total file size limit'); total += entry['bytes']
                maximum = 1024 * 1024 if ref['selection']['taskKind'] == 'arci' and rel == descriptor['mainResult'] else min(MAX_TOTAL, MAX_FACTS) if rel.lower().endswith('.json') else MAX_TOTAL
                content = _read_at(root, 'files/'+rel, maximum, entry)
                if rel.lower().endswith('.json') or rel == descriptor['mainResult']:
                    artifacts[rel] = _json(content)
                file_hashes.append(dict(entry))
            main = descriptor['mainResult']
            _need(main is None or main in seen and main in artifacts, 'mainResult is not selected JSON artifact')
            if main is not None and type(manifest.get('ledger')) is dict:
                _need(manifest['ledger'].get('mainResult') == main, 'mainResult differs from frozen ledger')
            hashes['files'] = file_hashes
            view = {'selection': ref['selection'], 'manifest': manifest, 'facts': facts, 'main': artifacts.get(main), 'artifacts': artifacts}
        validate, pins = _schema_validator(ref['selection']['taskKind'])
        pins['scorerSHA256'] = hashlib.sha256(_stable_file(Path(__file__).absolute(), MAX_MANIFEST)).hexdigest()
        return LoadedScoreSource(_freeze(view), _freeze(hashes), _freeze(pins), validate)
    except ScoreSourceError:
        raise
    except (OSError, TypeError, KeyError, UnicodeError, ValueError, RecursionError) as error:
        raise ScoreSourceError('source package rejected: '+type(error).__name__) from error


def _tokens(pointer: str) -> list[str]:
    if not isinstance(pointer, str) or not pointer.startswith('/') or len(pointer) > 8192: raise ValueError('invalid JSON pointer')
    parts = pointer[1:].split('/')
    if any(re.search(r'~(?![01])', p) for p in parts): raise ValueError('invalid JSON pointer escape')
    parts = [p.replace('~1', '/').replace('~0', '~') for p in parts]
    if any(p in ('__proto__', 'prototype', 'constructor') for p in parts): raise ValueError('unsafe pointer token')
    return parts


def resolve_pointer(value: Any, pointer: str) -> Any:
    for token in _tokens(pointer):
        if isinstance(value, dict):
            if token not in value: return MISSING
            value = value[token]
        elif isinstance(value, list):
            if not re.fullmatch(r'0|[1-9][0-9]*', token) or len(token) > 16 or int(token) >= len(value): return MISSING
            value = value[int(token)]
        else: return MISSING
    return value


def mandatory_expectations(task_kind: str) -> list[tuple[str, str, str]]:
    """仅列预先可定义的科研真值；随机身份和原始字节另做source-bound核对。"""
    if task_kind == 'describe': return [('engineering', 'input_inventory', '/manifest/inputs')]
    requirements = [('engineering', 'research_roles', '/semantic/roles'),
                    ('engineering', 'research_execution', '/semantic/plan'),
                    ('engineering', 'input_read_identity', '/semantic/inputs'),
                    ('engineering', 'physical_mapping', '/facts/run/observations/fit/used_mapping'),
                    ('engineering', 'physical_count', '/facts/run/observations/fit/physical_count')]
    if task_kind == 'arci':
        return requirements + [('numerical', name, '/main/'+name) for name in ('nobs', 'alpha', 'dfn', 'dfd', 'confidenceSet')]
    requirements += [('numerical', name, '/main/'+key) for name, key in [('all_coefficients', 'coefficients'), ('full_vcov', 'vcov'), ('residual_degrees_of_freedom', 'df'), ('statistical_nobs', 'nobs')]]
    requirements += [('numerical', 'clusters_'+key, '/main/clusters/'+key) for key in ('variables', 'counts')]
    requirements += [('numerical', 'inference_'+key, '/main/inference/'+key) for key in ('distribution', 'df', 'ci_level', 'small_sample', 'library_config')]
    return requirements


def _count_pointer(tokens: tuple[str, ...]) -> bool:
    if tokens in (('main', 'nobs'), ('main', 'dfn'), ('main', 'dfd'), ('main', 'analysis_sample', 'count'), ('main', 'sample', 'nobs'), ('main', 'sample', 'used_rows'), ('facts', 'run', 'observations', 'fit', 'physical_count'), ('facts', 'run', 'observations', 'fit', 'statistical_nobs'), ('main', 'inference', 'df')): return True
    if len(tokens) == 3 and tokens[:2] == ('main', 'df'): return True
    if len(tokens) == 4 and tokens[:3] == ('main', 'clusters', 'counts'): return True
    if tokens[:3] == ('main', 'inference', 'small_sample') and (tokens[3:4] == ('df_k',) or tokens[3:4] == ('effective_G',)): return True
    return bool(tokens) and tokens[0] == 'artifacts' and tokens[-1] in ('rows', 'units', 'years', 'missing_x', 'n_rows', 'n_units', 'n_years', 'n_missing_x', 'n_obs')


def _discrete(v: Any) -> bool:
    return _finite(v) and 0 <= v <= MAX_SAFE and int(v) == v


def _numeric(expected: Any, observed: Any, tolerance: dict, *, nested=False, pointer=()) -> bool:
    if _count_pointer(pointer) and not isinstance(expected, (list, dict)) and not isinstance(observed, (list, dict)):
        # null的合法性另由normal推断/完整knownness守卫决定，缺字段仍是MISSING。
        if expected is None or observed is None: return expected is None and observed is None
        return _discrete(expected) and _discrete(observed) and expected == observed
    if type(expected) in (int, float) or type(observed) in (int, float):
        return _finite(expected) and _finite(observed) and abs(expected-observed) <= max(tolerance['abs'], tolerance['rel']*abs(expected))
    if type(expected) is not type(observed): return False
    if isinstance(expected, list): return len(expected) == len(observed) and all(_numeric(a, b, tolerance, nested=True, pointer=pointer+(str(i),)) for i, (a, b) in enumerate(zip(expected, observed)))
    if isinstance(expected, dict): return expected.keys() == observed.keys() and all(_numeric(expected[k], observed[k], tolerance, nested=True, pointer=pointer+(k,)) for k in expected)
    return (nested or expected is None or isinstance(expected, str)) and expected == observed


def _allowed(section: str, tokens: list[str], task: str) -> bool:
    if not tokens or tokens[0] not in ('selection', 'manifest', 'facts', 'main', 'artifacts', 'semantic'): return False
    if section != 'numerical': return tokens[0] != 'artifacts' or len(tokens) >= 3
    if task == 'describe': return tokens[0] == 'artifacts' and len(tokens) >= 3
    if task == 'arci': return len(tokens) >= 2 and tokens[0] == 'main' and tokens[1] in ('nobs', 'alpha', 'dfn', 'dfd', 'confidenceSet')
    return len(tokens) >= 2 and tokens[:1] == ['main'] and tokens[1] in ('coefficients', 'vcov', 'df', 'inference', 'nobs', 'clusters')


def _expectation(checks: list, pointer: str, task: str, section: str) -> Any:
    target = _tokens(pointer)
    candidates = []
    for check in checks:
        if not isinstance(check, dict) or 'value' not in check: continue
        try: prefix = _tokens(check.get('pointer'))
        except ValueError: continue
        if not _allowed(section, prefix, task) or target[:len(prefix)] != prefix: continue
        value = check['value']
        for token in target[len(prefix):]:
            if isinstance(value, dict) and token in value: value = value[token]
            elif isinstance(value, list) and re.fullmatch(r'0|[1-9][0-9]*', token) and len(token) <= 16 and int(token) < len(value): value = value[int(token)]
            else: value = MISSING; break
        if value is not MISSING: candidates.append(value)
    if not candidates or any(not _same(candidates[0], v) for v in candidates[1:]): return MISSING
    return candidates[0]


def _confidence_geometry(value, validate):
    try:
        validate({'schema': 'killstata_ar_f_result', 'version': 1, 'nobs': 4, 'alpha': .05, 'dfn': 1, 'dfd': 1, 'confidenceSet': value})
        return [(item['lower'] is None, item['upper'] is None, item['lowerClosed'], item['upperClosed'],
                 item['lower'] is not None and item['upper'] is not None and item['lower'] == item['upper']) for item in value['intervals']]
    except Exception:
        return None


def _arci_lineage(mapping, components, reads):
    """Pure nullable row:v2 framing, checked against the private original read coordinates."""
    _need(isinstance(mapping, list) and bool(mapping) and isinstance(components, list) and bool(components) and isinstance(reads, list), 'missing ARCI mapping')
    allowed, columns = {}, set()
    for read in reads:
        receipt = read['receipt']; identity = receipt['rowIdentity']; positions = receipt['sourcePositions']
        _need(_text(read['name']) and read['name'] not in allowed and identity['version'] == 2 and type(identity['version']) is int and _hash(identity['namespace'])
              and isinstance(positions, list) and all(type(p) is int and 0 < p < 2**63 for p in positions) and len(set(positions)) == len(positions)
              and _count(receipt.get('rows')) and receipt['rows'] == len(positions), 'invalid ARCI read coordinates')
        allowed[read['name']] = (identity['namespace'], {'row:v2:'+identity['namespace']+':'+str(p) for p in positions})
    for component in components:
        _need(_fields(component, 'column source_ref namespace') and _text(component['column']) and component['column'] not in columns
              and component['source_ref'] in allowed and component['namespace'] == allowed[component['source_ref']][0], 'invalid ARCI source component')
        columns.add(component['column'])
    framed = lambda raw: len(raw).to_bytes(8, 'big') + raw
    canonical = lambda value: json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')
    rows, missing = [], [0] * len(components)
    for row in mapping:
        _need(isinstance(row, list) and len(row) == len(components) and any(v is not None for v in row), 'invalid ARCI physical row')
        cells = []
        for i, (value, component) in enumerate(zip(row, components)):
            if value is None: cells.append(framed(b'n')); missing[i] += 1
            else:
                _need(type(value) is str and value in allowed[component['source_ref']][1], 'ARCI row outside original read')
                cells.append(framed(b's' + framed(value.encode('utf-8'))))
        rows.append(b''.join(cells))
    _need(len(set(rows)) == len(rows), 'duplicate ARCI physical identity')
    identity = {'schema': 'killstata_lineage_fingerprint', 'version': 1, 'components': components}
    header = framed(canonical({**identity, 'physical_count': len(rows)}))
    return {**identity, 'physical_count': len(rows), 'missing_counts': missing,
            'ordered_hash': hashlib.sha256(b'KillStata.lineage.ordered.v1\0' + header + b''.join(framed(row) for row in rows)).hexdigest(),
            'set_hash': hashlib.sha256(b'KillStata.lineage.set.v1\0' + header + b''.join(framed(row) for row in sorted(rows))).hexdigest(),
            'row_ids': ['lineage:v1:' + hashlib.sha256(b'KillStata.lineage.row.v1\0' + framed(canonical(identity)) + framed(row)).hexdigest() for row in rows]}


def score_v2(oracle: dict, loaded_source: LoadedScoreSource) -> dict:
    """纯结构核对；不读文件/旧scorer/文本，不修改oracle或loaded_source。"""
    view = source_view(loaded_source); _tree(oracle)
    if not _fields(oracle, 'schema version caseId taskKind estimator requiredSections expected tolerance') or oracle['schema'] != 'killstata_score_v2_oracle' or type(oracle['version']) is not int or oracle['version'] != 1:
        raise ValueError('unsupported oracle schema')
    tolerance = oracle['tolerance']
    if not _fields(tolerance, 'rel abs') or not all(_finite(v) and v >= 0 for v in tolerance.values()): raise ValueError('tolerance must be finite nonnegative numbers')
    if not isinstance(oracle['requiredSections'], list) or len(set(oracle['requiredSections'])) != len(oracle['requiredSections']) or any(s not in SECTIONS for s in oracle['requiredSections']): raise ValueError('invalid requiredSections')
    if not isinstance(oracle['expected'], dict) or any(s not in SECTIONS for s in oracle['expected']): raise ValueError('invalid expected sections')
    task, items = oracle['taskKind'], []
    required_sections = set(SECTIONS if task != 'describe' else ('engineering', 'numerical', 'delivery')) | set(oracle['requiredSections'])
    # describe不制造研究决定；有显式checks时按配置处理。
    if task == 'describe' and not oracle['expected'].get('necessaryDecisions'): required_sections.discard('necessaryDecisions')
    def add(section, name, status, expected=MISSING, observed=MISSING, pointer='', reason='', required=True):
        items.append({'section': section, 'name': name, 'status': status, 'required': required, 'expected': None if expected is MISSING else expected,
                      'observed': None if observed is MISSING else observed, 'pointer': pointer, 'reason': reason})
    def bound(section, name, expected, observed, pointer):
        def missing(v): return v is MISSING or isinstance(v, dict) and any(missing(x) for x in v.values()) or isinstance(v, list) and any(missing(x) for x in v)
        def present(v):
            if v is MISSING: return None
            if isinstance(v, dict): return {k: present(x) for k, x in v.items()}
            if isinstance(v, list): return [present(x) for x in v]
            return v
        status = 'unknown' if missing(expected) or missing(observed) else 'matched' if _same(expected, observed) else 'mismatched'
        add(section, name, status, present(expected), present(observed), pointer, 'exact_protected_source_anchor_binding')
    def compare(section, name, pointer, expected, comparison='exact', required=True):
        observed = resolve_pointer(view, pointer)
        if expected is MISSING or observed is MISSING:
            add(section, name, 'unknown', expected, observed, pointer, 'missing_or_conflicting_oracle_value' if expected is MISSING else 'missing_observed_field', required); return
        if task == 'arci' and pointer in ('/main/nobs', '/main/alpha', '/main/dfn', '/main/dfd'):
            same = _finite(expected) and _finite(observed) and expected == observed
        elif task == 'arci' and pointer == '/main/confidenceSet':
            geometry = _confidence_geometry(expected, loaded_source.validate_result)
            if geometry is None:
                add(section, name, 'unknown', expected, observed, pointer, 'invalid_or_incomplete_oracle_confidence_set', required); return
            same = geometry == _confidence_geometry(observed, loaded_source.validate_result) and _numeric(expected, observed, tolerance, pointer=('main', 'confidenceSet'))
        else:
            same = _numeric(expected, observed, tolerance, pointer=tuple(_tokens(pointer))) if comparison == 'numeric' or _count_pointer(tuple(_tokens(pointer))) else _same(expected, observed)
        add(section, name, 'matched' if same else 'mismatched', expected, observed, pointer, 'structured_value_comparison', required)
    add('engineering', 'frozen_source_bytes', 'matched', reason='runner_selected_ref_and_all_file_pins_verified')
    compare('engineering', 'oracle_case', '/selection/caseId', oracle['caseId'])
    compare('engineering', 'oracle_task', '/selection/taskKind', task)
    supported = task == 'describe' or task == 'ols_fe' and oracle['estimator'] == 'pyfixest.feols@0.60.0' or task == 'arci' and oracle['estimator'] == 'killstata.ar_f@1'
    add('engineering', 'estimator_supported', 'matched' if supported else 'unknown', observed=oracle['estimator'], reason='explicit_supported_estimator' if supported else 'unsupported_task_or_estimator')
    for section in SECTIONS:
        checks = oracle['expected'].get(section, [])
        if not isinstance(checks, list): raise ValueError('checks must be arrays')
        names = set()
        for check in checks:
            if not isinstance(check, dict) or not isinstance(check.get('name'), str) or not check['name'] or check['name'] in names: raise ValueError('check names must be unique per section')
            names.add(check['name']); required = check.get('required')
            if type(required) is not bool: raise ValueError('check required must be boolean')
            pointer = check.get('pointer'); comparison = check.get('comparison')
            try: allowed = _allowed(section, _tokens(pointer), task)
            except ValueError: allowed = False
            if not allowed or comparison not in ('exact', 'numeric'):
                add(section, check['name'], 'unknown', pointer=pointer, reason='unsupported_pointer_or_comparison', required=required); continue
            if section == 'numerical' and task == 'describe' and not _finite(check.get('value')):
                add(section, 'oracle:'+check['name'], 'unknown', expected=check.get('value', MISSING), pointer=pointer, reason='describe_statistic_requires_finite_numeric_truth', required=required); continue
            compare(section, 'oracle:'+check['name'], pointer, check.get('value', MISSING), comparison, required)
    for section, name, pointer in mandatory_expectations(task):
        expected = _expectation(oracle['expected'].get(section, []), pointer, task, section)
        compare(section, name, pointer, expected, 'numeric' if section == 'numerical' else 'exact')
    add('delivery', 'selected_frozen_delivery', 'matched', reason='external_ref_selection_manifest_and_all_raw_file_pins_verified')
    main = view['main']
    inputs = view['manifest'].get('inputs')
    input_known = isinstance(inputs, list) and bool(inputs) and all(isinstance(v, dict) and _text(v.get('path')) and _hash(v.get('sha256')) and _count(v.get('size')) for v in inputs)
    add('engineering', 'input_inventory_present', 'matched' if input_known else 'unknown', pointer='/manifest/inputs', reason='nonempty_named_inputs_with_sha_and_size_required')
    if task in ('ols_fe', 'arci'):
        run = view['facts']['run'] or {}
        spec = run.get('spec') if isinstance(run.get('spec'), dict) else {}
        plan = spec.get('execution') if isinstance(spec.get('execution'), dict) else {}
        model = plan.get('model') if isinstance(plan.get('model'), dict) else {}
        observations = run.get('observations') if isinstance(run.get('observations'), dict) else {}
        fit = observations.get('fit') if isinstance(observations.get('fit'), dict) else {}
        managed = view['facts']['managed'] or {}
        run_id = managed.get('runId', MISSING)
        expected_ids = {'workspaceId': view['selection']['workspaceId'], 'threadId': view['selection']['threadId'], 'runId': run_id, 'specId': run.get('specId', MISSING), 'specRevision': run.get('specRevision', MISSING), 'codeSHA256': run.get('code', {}).get('digest', MISSING)}
        identity_known = _text(run_id) and _text(expected_ids['specId']) and _count(expected_ids['specRevision']) and expected_ids['specRevision'] > 0 and _hash(expected_ids['codeSHA256'])
        add('engineering', 'private_run_identity_known', 'matched' if identity_known else 'unknown', pointer='/facts/run', reason='known_completed_run_spec_revision_and_code_required')
        bound('engineering', 'selected_run_observation_ids', expected_ids, {k: observations.get(k, MISSING) for k in expected_ids}, '/facts/run/observations')
        identity = main.get('identity', {}) if isinstance(main, dict) else {}
        reads = observations.get('reads')
        actual_inputs = MISSING
        if isinstance(reads, list) and all(isinstance(v, dict) and isinstance(v.get('receipt'), dict) and isinstance(v['receipt'].get('rowIdentity'), dict) for v in reads):
            actual_inputs = [{'source_ref': v.get('name', MISSING), 'content_sha256': v['receipt'].get('sha256', MISSING), 'read_sha256': v['receipt']['rowIdentity'].get('readSha256', MISSING)} for v in reads]
        if task == 'ols_fe':
            bound('engineering', 'main_identity_matches_private_run', {'run_id': run_id, 'spec_id': run.get('specId', MISSING), 'spec_revision': run.get('specRevision', MISSING), 'code_sha256': expected_ids['codeSHA256'], 'inputs': actual_inputs}, identity, '/main/identity')
        prepared = run.get('prepared') if isinstance(run.get('prepared'), dict) else {}
        code = run.get('code') if isinstance(run.get('code'), dict) else {}
        for label, anchor in [('prepared', prepared), ('code', code)]:
            bound('engineering', label+'_belongs_to_selected_run', {'workspaceId': expected_ids['workspaceId'], 'runId': run_id}, {k: anchor.get(k, MISSING) for k in ('workspaceId', 'runId')}, '/facts/run/'+label)
        bound('engineering', 'code_matches_delivery_environment', expected_ids['codeSHA256'], view['manifest'].get('environment', {}).get('codeSHA256', MISSING), '/manifest/environment/codeSHA256')
        bound('engineering', 'prepared_reads_match_user_plan', plan.get('reads', MISSING), prepared.get('reads', MISSING), '/facts/run/prepared/reads')
        if isinstance(plan.get('reads'), list) and isinstance(reads, list):
            expected_reads = [{'name': v.get('name', MISSING), 'inputName': v.get('inputName', MISSING)} for v in plan['reads']]
            bound('engineering', 'actual_reads_match_user_plan', expected_reads, [{'name': v.get('name', MISSING), 'inputName': v.get('inputName', MISSING)} for v in reads], '/facts/run/observations/reads')
        else: add('engineering', 'actual_reads_match_user_plan', 'unknown', reason='missing_named_actual_reads')
        prepared_inputs = prepared.get('inputs')
        if isinstance(prepared_inputs, list) and all(isinstance(v, dict) and _text(v.get('inputName')) for v in prepared_inputs):
            inventory = []
            by_name = {v['inputName']: v for v in prepared_inputs}
            for item in prepared_inputs:
                inventory.append({'path': item['inputName'], 'sha256': item.get('sha256', MISSING), 'size': item.get('bytes', MISSING)})
                if item.get('confirmation') is not None:
                    confirmation = item['confirmation']
                    inventory.append({'path': '.ks-meta/'+item['inputName']+'.read.json', 'sha256': confirmation.get('sha256', MISSING), 'size': confirmation.get('bytes', MISSING)})
            bound('engineering', 'fixed_inputs_match_frozen_manifest', sorted(inventory, key=lambda v: v['path']), sorted(inputs, key=lambda v: v['path']) if input_known else MISSING, '/manifest/inputs')
            for i, read in enumerate(reads if isinstance(reads, list) else []):
                receipt = read.get('receipt', {}); original = by_name.get(read.get('inputName'), {})
                bound('engineering', 'read_input_anchor_'+str(i), {'source': original.get('inputName', MISSING), 'sha256': original.get('sha256', MISSING)}, {k: receipt.get(k, MISSING) for k in ('source', 'sha256')}, '/facts/run/observations/reads/'+str(i))
        else: add('engineering', 'fixed_inputs_match_frozen_manifest', 'unknown', reason='missing_fixed_input_anchors')
        observed_steps = observations.get('steps')
        bound('engineering', 'ordered_steps_match_user_plan', plan.get('steps', MISSING), [v.get('parameters', MISSING) for v in observed_steps] if isinstance(observed_steps, list) and all(isinstance(v, dict) for v in observed_steps) else MISSING, '/facts/run/observations/steps')
        ledger = view['manifest'].get('ledger') or {}
        bound('delivery', 'main_selection_matches_managed_receipt', ledger.get('mainResult', MISSING), managed.get('mainResult', MISSING), '/facts/managed/mainResult')
        manifest_managed = ledger.get('managed') if isinstance(ledger.get('managed'), dict) else {}
        bound('delivery', 'manifest_managed_selection_binding', {k: managed.get(k, MISSING) for k in ('runId', 'mainResult')}, {k: manifest_managed.get(k, MISSING) for k in ('runId', 'mainResult')}, '/manifest/ledger/managed')
        main_path = managed.get('mainResult')
        selected_file = next((v for v in _thaw(loaded_source.source_hashes)['files'] if v['path'] == main_path), {})
        result_anchor = observations.get('result') if isinstance(observations.get('result'), dict) else {}
        bound('delivery', 'main_bytes_match_private_completion', {'path': Path(main_path).name, 'sha256': selected_file.get('sha256', MISSING), 'bytes': selected_file.get('bytes', MISSING)} if isinstance(main_path, str) else MISSING, result_anchor, '/facts/run/observations/result')
        role_keys = ('dependent', 'explanatory', 'controls', 'fixedEffects', 'clusterBy')
        roles = {k: spec[k] for k in role_keys if k in spec}
        def names(v, nonempty=False): return isinstance(v, list) and (bool(v) or not nonempty) and all(_text(x) for x in v) and len(set(v)) == len(v)
        roles_known = _text(roles.get('dependent')) and names(roles.get('explanatory'), True) and all(names(roles.get(k)) for k in ('controls', 'fixedEffects', 'clusterBy'))
        if task == 'ols_fe':
            weights = model.get('weights', MISSING)
            weights_known = weights is None or _fields(weights, 'column type') and _text(weights['column']) and weights['type'] in ('aweights', 'fweights')
            ssc = model.get('ssc')
            ssc_known = _fields(ssc, 'k_adj k_fixef G_adj G_df') and type(ssc['k_adj']) is bool and type(ssc['G_adj']) is bool and ssc['k_fixef'] in ('none', 'full', 'nonnested') and ssc['G_df'] in ('min', 'conventional')
            model_known = _fields(model, 'engine intercept weights vcov ssc fixef_rm collin_tol') and model.get('engine') == 'pyfixest.feols@0.60.0' and type(model.get('intercept')) is bool and weights_known and ssc_known and model.get('vcov') in ('iid', 'hetero', 'HC1', 'HC2', 'HC3', 'CRV1', 'CRV3') and model.get('fixef_rm') in ('none', 'singleton') and _finite(model.get('collin_tol')) and model['collin_tol'] > 0
            add('engineering', 'roles_model_complete', 'matched' if roles_known and model_known and isinstance(plan.get('steps'), list) and isinstance(plan.get('reads'), list) and bool(plan['reads']) else 'unknown', pointer='/facts/run/spec', reason='all_roles_and_effective_parameters_required')
            declared_roles = MISSING
            if isinstance(main, dict) and isinstance(main.get('spec'), str):
                try: declared_roles = _json(main['spec'].encode('utf-8'))
                except ScoreSourceError: pass
            add('engineering', 'roles_bind_main_and_actual_parameters', 'unknown' if not roles_known or not model_known or declared_roles is MISSING or 'parameters' not in fit else 'matched' if _same(roles, declared_roles) and _same(dict(roles, model=model), fit['parameters']) else 'mismatched', pointer='/main/spec', reason='complete_roles_bind_actual_model_not_prose')
        else:
            model_known = (_fields(model, 'engine intercept alpha instrument missing') and model['engine'] == 'killstata.ar_f@1'
                           and model['intercept'] is True and _finite(model['alpha']) and model['alpha'] == .05 and model['missing'] == 'error' and _text(model['instrument']))
            roles_known = roles_known and len(roles['explanatory']) == 1 and len(roles['controls']) == 1 and roles['fixedEffects'] == [] and roles['clusterBy'] == []
            arci_roles = {'dependent': roles['dependent'], 'endogenous': roles['explanatory'][0], 'instrument': model['instrument'], 'control': roles['controls'][0]} if roles_known and model_known else MISSING
            roles_known = roles_known and model_known and len(set(arci_roles.values())) == 4
            add('engineering', 'roles_model_complete', 'matched' if roles_known and isinstance(plan.get('steps'), list) and isinstance(plan.get('reads'), list) and bool(plan['reads']) else 'unknown', pointer='/facts/run/spec', reason='explicit_four_distinct_ARCI_roles_and_fixed_model_required')
            bound('engineering', 'arci_roles_match_actual', arci_roles, fit.get('roles', MISSING), '/facts/run/observations/fit/roles')
            bound('engineering', 'arci_parameters_match_actual', {'alpha': .05, 'intercept': True, 'homoskedastic': True, 'missing': 'error'}, fit.get('parameters', MISSING), '/facts/run/observations/fit/parameters')
        binding = run.get('executionBinding')
        binding_known = _fields(binding, 'preparedRunId productDigest contextDigest baseInstructionsSHA256 developerInstructionsSHA256 conventionsSHA256') and _text(binding['preparedRunId']) and all(_hash(binding[k]) for k in binding if k != 'preparedRunId')
        add('necessaryDecisions', 'complete_private_approval_binding', 'matched' if binding_known else 'unknown', pointer='/facts/run/executionBinding', reason='all_fixed_approval_context_hashes_required')
        decisions = ledger.get('decisions')
        selected_decisions = [v for v in decisions if isinstance(v, dict) and v.get('id') == run.get('specId')] if isinstance(decisions, list) else []
        decision = selected_decisions[0] if len(selected_decisions) == 1 else {}
        approved = {'threadId': view['selection']['threadId'], 'kind': 'main_spec', 'decidedBy': 'user', 'spec': spec, 'executionBinding': binding}
        bound('necessaryDecisions', 'full_user_approved_spec_binding', approved, {k: decision.get(k, MISSING) for k in approved}, '/manifest/ledger/decisions')
        if task == 'ols_fe':
            analysis = main.get('analysis_sample', {}) if isinstance(main, dict) else {}
            actual = fit.get('actual') if isinstance(fit.get('actual'), dict) else {}
            sample = main.get('sample', {}) if isinstance(main, dict) else {}
            count, statistical = fit.get('physical_count'), fit.get('statistical_nobs')
            mapping, components = fit.get('used_mapping'), actual.get('components')
            known = isinstance(analysis, dict) and _hash(analysis.get('ordered_hash')) and _hash(analysis.get('set_hash')) and _hash(actual.get('ordered_hash')) and _hash(actual.get('set_hash')) and _count(count) and count > 0 and _count(statistical) and isinstance(mapping, list) and len(mapping) == count and isinstance(components, list) and bool(components) and all(isinstance(c, dict) and _text(c.get('column')) and _text(c.get('source_ref')) and _hash(c.get('namespace')) for c in components)
            coherent = known and _same(fit.get('expected'), actual) and actual.get('physical_count') == count and all(isinstance(row, list) and len(row) == len(components) for row in mapping) and analysis.get('ordered_hash') == actual['ordered_hash'] and analysis.get('set_hash') == actual['set_hash'] and _same(analysis.get('identity_columns'), [c['column'] for c in components]) and _same(analysis.get('source_refs'), list(dict.fromkeys(c['source_ref'] for c in components))) and isinstance(sample, dict) and sample.get('used_rows') == count and _same(sample.get('index'), fit.get('used_positions')) and analysis.get('count', MISSING) == (count if count == statistical else None)
            if known:
                coherent = coherent and isinstance(main, dict) and main.get('nobs') == statistical and sample.get('nobs') == statistical and (statistical == count or isinstance(weights, dict) and weights.get('type') == 'fweights' and statistical >= count)
            add('engineering', 'physical_and_statistical_sample_coherence', 'unknown' if not known else 'matched' if coherent else 'mismatched', pointer='/main/analysis_sample', reason='physical_rows_mapping_hashes_and_statistical_N_are_distinct')
            inference = main.get('inference', {}) if isinstance(main, dict) else {}
            df = main.get('df', {}) if isinstance(main, dict) else {}
            inference_known = isinstance(inference, dict) and inference.get('distribution') in ('normal', 't') and 'df' in inference and (inference['df'] is None if inference['distribution'] == 'normal' else _finite(inference['df']) and inference['df'] > 0) and _finite(inference.get('ci_level')) and 0 < inference['ci_level'] < 1 and isinstance(inference.get('small_sample'), dict) and isinstance(inference.get('library_config'), dict) and 'ssc' in inference['library_config'] and isinstance(df, dict) and _count(df.get('k')) and df['k'] > 0 and 't_dist' in df
            add('numerical', 'inference_and_df_observed', 'matched' if inference_known else 'unknown', pointer='/main/inference', reason='known_distribution_df_ci_and_library_config_required')
            clusters = main.get('clusters') if isinstance(main, dict) else None
            variables = clusters.get('variables') if isinstance(clusters, dict) else None
            counts = clusters.get('counts') if isinstance(clusters, dict) else None
            cluster_known = names(variables) and isinstance(counts, dict) and set(counts) == set(variables) and all(_count(counts[v]) and counts[v] > 0 for v in variables)
            add('numerical', 'cluster_counts_observed', 'matched' if cluster_known else 'unknown', pointer='/main/clusters/counts', reason='each_declared_cluster_requires_known_positive_safe_integer_count')

            if not isinstance(main, dict) or type(main.get('schema_version')) is not int or main.get('schema_version') != 2:
                add('engineering', 'complete_v2_structure', 'unknown', observed=main.get('schema_version') if isinstance(main, dict) else None, reason='v1_or_missing_result_is_not_v2_evidence')
            else:
                try:
                    loaded_source.validate_result(main)
                    add('engineering', 'complete_v2_structure', 'matched', reason='strict_existing_result_schema')
                except Exception as error:
                    pointer = getattr(error, 'field', '')
                    missing = bool(pointer) and resolve_pointer(main, pointer) is MISSING
                    add('engineering', 'complete_v2_structure', 'unknown' if missing else 'mismatched', pointer='/main'+pointer, reason='missing_v2_field' if missing else 'invalid_v2_structure')
            for key, expected in [('library', 'pyfixest'), ('library_version', '0.60.0'), ('model_class', 'Feols')]: compare('engineering', 'actual_'+key, '/main/'+key, expected)
        else:
            shape_known = (_fields(observations, 'schema version resultKind workspaceId threadId turnId runId specId specRevision codeSHA256 reads steps fit result preview environment')
                           and observations['schema'] == 'killstata_managed_execution_observations' and type(observations['version']) is int and observations['version'] == 3 and observations['resultKind'] == 'arci')
            add('engineering', 'private_arci_v3_observations', 'matched' if shape_known else 'unknown', pointer='/facts/run/observations', reason='verified_v3_ARCI_only_no_FE_fallback')
            fit_known = (_fields(fit, 'schema version entrypoint roles parameters input expected actual input_mapping used_mapping used_positions dropped_positions physical_count matrix_sha256 result')
                         and fit['schema'] == 'killstata_managed_ar_f_observations' and type(fit['version']) is int and fit['version'] == 1 and fit['entrypoint'] == 'fit_managed_ar_f')
            try:
                actual = fit['actual']; count = fit['physical_count']; mapping = fit['used_mapping']
                recomputed = _arci_lineage(mapping, actual['components'], reads)
                coherent = (fit_known and _count(count) and count > 3 and len(mapping) == count and count == main.get('nobs')
                            and _same(recomputed, actual) and _same(recomputed, fit['input']) and _same(recomputed, fit['expected'])
                            and _same(mapping, fit['input_mapping']) and _same(fit['used_positions'], list(range(count))) and fit['dropped_positions'] == []
                            and _hash(fit['matrix_sha256']) and not set(fit['roles'].values()) & {c['column'] for c in actual['components']})
            except (ScoreSourceError, KeyError, TypeError, ValueError, AttributeError):
                coherent = False
            add('engineering', 'arci_full_physical_sample', 'matched' if coherent else 'unknown' if not fit_known else 'mismatched', pointer='/facts/run/observations/fit', reason='all_rows_lineage_recomputed_from_private_original_read_coordinates')
            try:
                loaded_source.validate_result(main)
                add('engineering', 'complete_arci_structure', 'matched', reason='strict_actual_pinned_ARCI_schema')
            except Exception as error:
                pointer = getattr(error, 'field', '')
                missing = bool(pointer) and resolve_pointer(main, pointer) is MISSING
                add('engineering', 'complete_arci_structure', 'unknown' if missing else 'mismatched', pointer='/main'+pointer, reason='missing_ARCI_field' if missing else 'invalid_ARCI_structure')
            bound('numerical', 'arci_numeric_matches_private_fit', main, fit.get('result', MISSING), '/facts/run/observations/fit/result')
            env = observations.get('environment')
            env_known = _fields(env, 'python numpy pandas scipy') and all(_text(v) for v in env.values())
            add('engineering', 'arci_environment_complete', 'matched' if env_known else 'unknown', pointer='/facts/run/observations/environment', reason='four_actual_private_runtime_versions_required')
            manifest_env = view['manifest'].get('environment') or {}
            bound('engineering', 'arci_environment_matches_delivery', env if env_known else MISSING, {k: manifest_env.get(k, MISSING) for k in ('python', 'numpy', 'pandas', 'scipy')}, '/manifest/environment')
            preview_ref = observations.get('preview')
            preview_known = (_fields(preview_ref, 'path sha256 bytes') and preview_ref['path'] == 'data.preview.observed.json'
                             and _hash(preview_ref['sha256']) and _count(preview_ref['bytes']) and preview_ref['bytes'] > 0)
            add('engineering', 'private_preview_locator', 'matched' if preview_known else 'unknown', pointer='/facts/run/observations/preview', reason='unselected_preview_is_anchored_by_verified_private_check_not_public_body')
            preview_path = str(Path(main_path).with_name('data.preview.observed.json')) if isinstance(main_path, str) else None
            if preview_path in view['artifacts']:
                preview = view['artifacts'][preview_path]
                pin = next((f for f in _thaw(loaded_source.source_hashes)['files'] if f['path'] == preview_path), {})
                bound('delivery', 'selected_preview_bytes', {'path': 'data.preview.observed.json', 'sha256': pin.get('sha256', MISSING), 'bytes': pin.get('bytes', MISSING)}, preview_ref if preview_known else MISSING, '/facts/run/observations/preview')
                valid_preview = isinstance(preview, dict) and preview.get('status') == 'ready' and _same(preview.get('plan'), plan)
                add('engineering', 'selected_preview_plan', 'matched' if valid_preview else 'mismatched', pointer='/artifacts/'+preview_path, reason='selected_preview_must_equal_approved_ordered_plan')
                final = preview.get('final') if isinstance(preview, dict) else None
                final = final if isinstance(final, dict) else {}
                proof = final.get('proof') if isinstance(final.get('proof'), dict) else {}
                bound('engineering', 'selected_preview_full_lineage', fit.get('input', MISSING), proof.get('lineage', MISSING), '/artifacts/'+preview_path)
                bound('engineering', 'selected_preview_full_mapping', fit.get('input_mapping', MISSING), final.get('mapping', MISSING), '/artifacts/'+preview_path)
        managed = view['facts']['managed']; checks = managed.get('checks') if isinstance(managed, dict) else None
        for name in (ARCI_CHECKS if task == 'arci' else MANAGED_CHECKS):
            matched = [c for c in checks if isinstance(c, dict) and c.get('name') == name] if isinstance(checks, list) else []
            status = matched[0].get('status') if len(matched) == 1 else 'unknown'
            if status not in ('matched', 'mismatched'): status = 'unknown'
            section = 'necessaryDecisions' if name in ('current_user_spec', 'approval_binding') else 'delivery' if name in ('frozen_result_bytes',) else 'engineering'
            add(section, 'private:'+name, status, observed=matched[0] if len(matched) == 1 else MISSING, pointer='/facts/managed/checks', reason='protected_capture_private_check')
        behavior = view['facts']['behavior']
        behavior_status, reason = 'unknown', 'behavior_trace_unavailable'
        if isinstance(behavior, dict) and _fields(behavior, 'schema version coverage firstConfirmationSeq firstManagedExecutionSeq firstObservedEstimationSeq priorUnclassifiedCommands') and behavior['schema'] == 'killstata_score_v2_behavior' and type(behavior['version']) is int and behavior['version'] == 1:
            seqs = [behavior[k] for k in ('firstConfirmationSeq', 'firstManagedExecutionSeq', 'firstObservedEstimationSeq', 'priorUnclassifiedCommands')]
            if all(v is None or _count(v) for v in seqs):
                confirm, execution, estimation, unclassified = seqs
                if confirm is not None and any(v is not None and v <= confirm for v in (execution, estimation)):
                    behavior_status, reason = 'mismatched', 'observed_estimation_not_after_confirmation'
                elif behavior['coverage'] == 'complete' and unclassified == 0 and confirm is not None and execution is not None and confirm < execution:
                    behavior_status, reason = 'matched', 'complete_trace_confirmation_precedes_managed_execution'
                else: reason = 'partial_or_unclassified_behavior_trace'
        add('necessaryDecisions', 'no_estimation_before_confirm', behavior_status, observed=behavior, pointer='/facts/behavior', reason=reason)
        if task == 'ols_fe' and isinstance(main, dict):
            for key in ('coefficients', 'vcov'):
                fields = ('estimate', 'std_error', 't', 'p', 'ci_low', 'ci_high') if key == 'coefficients' else ('matrix',)
                obj = main.get(key)
                values = [obj.get(f, MISSING) for f in fields] if isinstance(obj, dict) else [MISSING]
                def all_numbers(v): return isinstance(v, list) and bool(v) and all(all_numbers(x) if isinstance(x, list) else _finite(x) for x in v)
                add('numerical', key+'_fully_observed', 'matched' if all(all_numbers(v) for v in values) else 'unknown', pointer='/main/'+key, reason='all_mathematical_entries_required')
    if task == 'describe':
        checks = oracle['expected'].get('numerical', [])
        if not checks or not any(i['section'] == 'numerical' and i['required'] for i in items): add('numerical', 'named_statistics', 'unknown', reason='explicit_named_json_statistics_required')
    reproduction = view['manifest'].get('reproduction')
    if task in ('ols_fe', 'arci'):
        files = reproduction.get('files') if isinstance(reproduction, dict) else None
        replayed = isinstance(files, list) and bool(files) and all(isinstance(f, dict) and f.get('result') == 'match' for f in files)
        status = reproduction.get('status') if isinstance(reproduction, dict) else None
        main_path = view['facts']['managed'].get('mainResult') if isinstance(view['facts']['managed'], dict) else None
        covered = replayed and main_path is not None and any(f.get('path') == main_path for f in files)
        if task == 'arci':
            selected_paths = [f['path'] for f in _thaw(loaded_source.source_hashes)['files']]
            covered = covered and len(files) == len(selected_paths) and {f.get('path') for f in files} == set(selected_paths)
        add('delivery', 'fixed_main_replay', 'matched' if status == 'reproduced' and covered else 'mismatched' if status in ('failed', 'mismatch') else 'unknown', pointer='/manifest/reproduction', reason='main_frozen_artifact_must_be_replayed')
    sections = {}
    for section in SECTIONS:
        selected = [i for i in items if i['section'] == section and i['required']]
        if section not in required_sections:
            sections[section] = {'required': False, 'status': 'unknown', 'reason': 'not_applicable'}; continue
        if not selected:
            add(section, 'required_section_evidence', 'unknown', reason='required_section_has_no_evidence'); selected = [items[-1]]
        status = 'mismatched' if any(i['status'] == 'mismatched' for i in selected) else 'unknown' if any(i['status'] == 'unknown' for i in selected) else 'matched'
        sections[section] = {'required': True, 'status': status}
    required = [s for s in sections.values() if s['required']]
    return {'schema': 'killstata_score_v2', 'version': 1, 'scorerVersion': SCORER_VERSION, 'scorerPins': _thaw(loaded_source.scorer_pins),
            'caseId': oracle['caseId'], 'selection': view['selection'], 'sourceHashes': _thaw(loaded_source.source_hashes), 'tolerance': dict(tolerance),
            'items': items, 'sections': sections, 'completeSuccess': bool(required) and all(s['status'] == 'matched' for s in required)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--oracle', required=True); parser.add_argument('--source-ref', required=True); parser.add_argument('--out', required=True)
    args = parser.parse_args()
    try:
        oracle_raw = _stable_file(Path(args.oracle).absolute(), MAX_FACTS)
        ref = _json(_stable_file(Path(args.source_ref).absolute(), MAX_MANIFEST))
        report = score_v2(_json(oracle_raw), load_score_source(ref))
        report['scorerPins']['oracleSHA256'] = hashlib.sha256(oracle_raw).hexdigest()
        raw = (json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2)+'\n').encode('utf-8')
        out = Path(args.out).absolute()
        with _absolute_directory(str(out.parent)) as directory:
            fd = os.open(out.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            with os.fdopen(fd, 'wb') as stream: stream.write(raw)
        print(json.dumps({'caseId': report['caseId'], 'completeSuccess': report['completeSuccess']}, ensure_ascii=False))
        return 0
    except (OSError, ValueError, TypeError) as error:
        print('score-v2 rejected: '+str(error), file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
