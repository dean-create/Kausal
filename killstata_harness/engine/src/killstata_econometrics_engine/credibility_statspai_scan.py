"""StatsPAI 静态调用与动态逃逸 AST 扫描器（纯标准库，fail-closed）。"""
from __future__ import annotations

import ast
from pathlib import Path
from typing import Any


def _attr_chain(node: ast.AST) -> list[str] | None:
    parts: list[str] = []
    cur: ast.AST = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return parts
    return None


def _func_param_names(func_node: ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda) -> set[str]:
    args = func_node.args
    names = {a.arg for a in (*args.posonlyargs, *args.args, *args.kwonlyargs)}
    if args.vararg is not None:
        names.add(args.vararg.arg)
    if args.kwarg is not None:
        names.add(args.kwarg.arg)
    return names


def _is_shadowed_by_param(node: ast.Name, parent_of: dict[int, ast.AST]) -> bool:
    prev: ast.AST = node
    cur: ast.AST | None = parent_of.get(id(node))
    while cur is not None:
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if prev in cur.body and node.id in _func_param_names(cur):
                return True
        elif isinstance(cur, ast.Lambda):
            if prev is cur.body and node.id in _func_param_names(cur):
                return True
        prev = cur
        cur = parent_of.get(id(cur))
    return False


def _root_name_node(expr: ast.AST) -> ast.Name | None:
    cur: ast.AST = expr
    while isinstance(cur, ast.Attribute):
        cur = cur.value
    return cur if isinstance(cur, ast.Name) else None


def _scan_statspai_tree(tree: ast.AST, calls: list[dict[str, Any]], dynamic: list[dict[str, Any]]) -> None:
    parent_of: dict[int, ast.AST] = {}
    for parent in ast.walk(tree):
        for child in ast.iter_child_nodes(parent):
            parent_of[id(child)] = parent

    mod_aliases: dict[str, str] = {}
    fn_aliases: dict[str, str] = {}
    importlib_aliases: set[str] = set()
    import_module_aliases: set[str] = set()
    builtins_aliases: set[str] = {"builtins"}
    dunder_imp_aliases: set[str] = {"__import__"}
    exec_aliases: set[str] = {"exec", "eval", "compile"}
    scope_aliases: set[str] = {"globals", "locals"}
    getattr_aliases: set[str] = {"getattr"}
    vars_aliases: set[str] = {"vars"}
    extra_meta_aliases: set[str] = set()
    sys_aliases: set[str] = set()
    sys_modules_aliases: set[str] = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name
                local = alias.asname or name.split(".")[0]
                if name == "statspai" or name.startswith("statspai."):
                    sub = name[len("statspai."):] if name.startswith("statspai.") else ""
                    mod_aliases[local] = sub
                elif name == "importlib":
                    importlib_aliases.add(local)
                elif name.startswith("importlib."):
                    importlib_aliases.add(local)
                    extra_meta_aliases.add(local)
                    dynamic.append({"line": node.lineno, "reason": f"导入元导入子模块 {name}"})
                elif name == "builtins":
                    builtins_aliases.add(local)
                elif name == "sys":
                    sys_aliases.add(local)
                elif name in ("runpy", "pkgutil") or name.startswith(("runpy.", "pkgutil.")):
                    extra_meta_aliases.add(local)
                    dynamic.append({"line": node.lineno, "reason": f"导入动态加载模块 {name}"})
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod == "statspai" or mod.startswith("statspai."):
                for alias in node.names:
                    if alias.name == "*":
                        dynamic.append({"line": node.lineno, "reason": "from statspai import * 动态导入"})
                        continue
                    local = alias.asname or alias.name
                    fn_aliases[local] = alias.name
            elif mod == "importlib" or mod.startswith("importlib."):
                for alias in node.names:
                    local = alias.asname or alias.name
                    if alias.name == "*":
                        dynamic.append({"line": node.lineno, "reason": f"from {mod} import * 动态导入"})
                    elif mod == "importlib" and alias.name == "import_module":
                        import_module_aliases.add(local)
                    elif mod == "importlib" and alias.name == "__import__":
                        dunder_imp_aliases.add(local)
                    else:
                        extra_meta_aliases.add(local)
                        dynamic.append({"line": node.lineno, "reason": f"从 {mod} 导入动态成员 {alias.name}"})
            elif mod == "builtins":
                for alias in node.names:
                    local = alias.asname or alias.name
                    if alias.name == "*":
                        dynamic.append({"line": node.lineno, "reason": "from builtins import * 动态导入"})
                    elif alias.name == "__import__":
                        dunder_imp_aliases.add(local)
                    elif alias.name in ("exec", "eval", "compile"):
                        exec_aliases.add(local)
                    elif alias.name in ("globals", "locals"):
                        scope_aliases.add(local)
                    elif alias.name == "getattr":
                        getattr_aliases.add(local)
                    elif alias.name == "vars":
                        vars_aliases.add(local)
            elif mod == "sys":
                for alias in node.names:
                    if alias.name == "*":
                        dynamic.append({"line": node.lineno, "reason": "from sys import * 动态导入"})
                    elif alias.name == "modules":
                        sys_modules_aliases.add(alias.asname or alias.name)
            elif mod in ("runpy", "pkgutil") or mod.startswith(("runpy.", "pkgutil.")):
                for alias in node.names:
                    extra_meta_aliases.add(alias.asname or alias.name)
                dynamic.append({"line": node.lineno, "reason": f"从动态加载模块 {mod} 导入成员"})

    sp_names = set(mod_aliases) | set(fn_aliases)
    meta_names = builtins_aliases | importlib_aliases | import_module_aliases | dunder_imp_aliases | exec_aliases | scope_aliases | extra_meta_aliases
    direct_call_name_ids: set[int] = set()
    direct_meta_name_ids: set[int] = set()

    def _is_sys_modules_expr(expr: ast.AST) -> bool:
        if isinstance(expr, ast.Name) and expr.id in sys_modules_aliases and not _is_shadowed_by_param(expr, parent_of):
            return True
        ch = _attr_chain(expr)
        if ch and len(ch) == 2 and ch[0] in sys_aliases and ch[1] == "modules":
            root = _root_name_node(expr)
            return root is not None and not _is_shadowed_by_param(root, parent_of)
        return False

    def _is_sensitive_import_target(name: str) -> bool:
        return (
            name.startswith(".")
            or name == "statspai" or name.startswith("statspai.")
            or name == "importlib" or name.startswith("importlib.")
            or name == "builtins" or name.startswith("builtins.")
            or name == "sys" or name.startswith("sys.")
            or name == "runpy" or name.startswith("runpy.")
            or name == "pkgutil" or name.startswith("pkgutil.")
        )

    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id == "__builtins__" and isinstance(node.ctx, ast.Load):
            if not _is_shadowed_by_param(node, parent_of):
                dynamic.append({"line": node.lineno, "reason": "访问 __builtins__ 动态入口"})
        elif isinstance(node, ast.Name) and node.id in sys_modules_aliases and isinstance(node.ctx, ast.Load):
            if not _is_shadowed_by_param(node, parent_of):
                dynamic.append({"line": node.lineno, "reason": "通过 sys.modules 动态访问模块"})
        elif isinstance(node, ast.Attribute) and node.attr in ("__globals__", "__builtins__", "__subclasses__", "__import__", "modules", "f_globals", "f_builtins"):
            dynamic.append({"line": node.lineno, "reason": f"通过 .{node.attr} 动态访问敏感属性或模块注册表"})
        elif isinstance(node, ast.Attribute) and node.attr == "__dict__":
            ch_val = _attr_chain(node.value)
            root = _root_name_node(node.value)
            if root is not None and not _is_shadowed_by_param(root, parent_of):
                if root.id in builtins_aliases or root.id in importlib_aliases or root.id in sys_aliases or (ch_val and "sys" in ch_val):
                    dynamic.append({"line": node.lineno, "reason": f"通过 {'.'.join(ch_val) if ch_val else root.id}.__dict__ 动态访问成员"})
        elif isinstance(node, ast.Call):
            chain = _attr_chain(node.func)
            root_func = _root_name_node(node.func)
            if root_func is not None and _is_shadowed_by_param(root_func, parent_of):
                continue

            if isinstance(node.func, ast.Attribute) and node.func.attr == "get" and _is_sys_modules_expr(node.func.value):
                dynamic.append({"line": node.lineno, "reason": "通过 sys.modules.get(...) 动态访问模块"})
                continue

            if (
                (isinstance(node.func, ast.Name) and node.func.id in exec_aliases)
                or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] in ("exec", "eval", "compile"))
            ):
                if root_func is not None:
                    direct_meta_name_ids.add(id(root_func))
                dynamic.append({"line": node.lineno, "reason": f"{'.'.join(chain) if chain else 'exec/eval'} 动态执行"})
                continue

            if (
                (isinstance(node.func, ast.Name) and node.func.id in scope_aliases)
                or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] in ("globals", "locals"))
            ):
                if root_func is not None:
                    direct_meta_name_ids.add(id(root_func))
                dynamic.append({"line": node.lineno, "reason": f"{'.'.join(chain) if chain else 'globals/locals'} 动态访问作用域"})
                continue

            is_dunder_imp = (
                (isinstance(node.func, ast.Name) and node.func.id in dunder_imp_aliases)
                or (chain and len(chain) == 2 and (chain[0] in builtins_aliases or chain[0] in importlib_aliases) and chain[1] == "__import__")
            )
            is_importlib_imp = (
                (isinstance(node.func, ast.Name) and node.func.id in import_module_aliases)
                or (chain and len(chain) == 2 and chain[0] in importlib_aliases and chain[1] == "import_module")
            )
            if is_dunder_imp or is_importlib_imp:
                if root_func is not None:
                    direct_meta_name_ids.add(id(root_func))
                imp_kind = "import_module" if is_importlib_imp else "__import__"
                kw_map = {kw.arg: kw.value for kw in node.keywords if kw.arg}
                has_star_kw = any(kw.arg is None for kw in node.keywords)
                arg0 = node.args[0] if node.args else kw_map.get("name")
                pkg_arg = (node.args[1] if len(node.args) >= 2 else kw_map.get("package")) if is_importlib_imp else None
                if has_star_kw or not isinstance(arg0, ast.Constant) or not isinstance(arg0.value, str):
                    dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 非常量动态导入"})
                elif _is_sensitive_import_target(arg0.value):
                    dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 动态导入 {arg0.value}"})
                elif pkg_arg is not None and (
                    not isinstance(pkg_arg, ast.Constant) or not isinstance(pkg_arg.value, str) or _is_sensitive_import_target(pkg_arg.value)
                ):
                    dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 通过 package 参数动态导入"})
                continue

            is_getattr_call = (
                (isinstance(node.func, ast.Name) and node.func.id in getattr_aliases)
                or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] == "getattr")
                or (isinstance(node.func, ast.Attribute) and node.func.attr == "__getattribute__")
            )
            if is_getattr_call:
                attr_arg = node.args[1] if len(node.args) >= 2 else next((kw.value for kw in node.keywords if kw.arg == "name"), None)
                if (
                    isinstance(attr_arg, ast.Constant)
                    and isinstance(attr_arg.value, str)
                    and attr_arg.value in ("__globals__", "__builtins__", "__subclasses__", "__import__", "modules", "__dict__", "__loader__", "__spec__", "f_globals", "f_builtins")
                ):
                    dynamic.append({"line": node.lineno, "reason": f"getattr 动态访问敏感属性 {attr_arg.value}"})
                    continue
                target_arg = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "object"), None)
                if target_arg is not None:
                    arg_chain = _attr_chain(target_arg)
                    arg_root = _root_name_node(target_arg)
                    if arg_chain and arg_root is not None and not _is_shadowed_by_param(arg_root, parent_of):
                        if arg_chain[0] in sp_names:
                            if (
                                isinstance(node.func, ast.Name)
                                and node.func.id == "getattr"
                                and len(arg_chain) == 1
                                and not node.keywords
                                and isinstance(attr_arg, ast.Constant)
                                and isinstance(attr_arg.value, str)
                                and attr_arg.value in ("__version__", "__name__", "__package__", "__file__")
                            ):
                                direct_call_name_ids.add(id(arg_root))
                                continue
                            dynamic.append({"line": node.lineno, "reason": "getattr 访问 statspai 成员"})
                            continue
                        if arg_chain[0] in builtins_aliases or arg_chain[0] in importlib_aliases or arg_chain[0] in sys_aliases or "sys" in arg_chain:
                            direct_meta_name_ids.add(id(arg_root))
                            dynamic.append({"line": node.lineno, "reason": f"getattr 访问 {'.'.join(arg_chain)} 成员"})
                            continue

            is_vars_call = (
                (isinstance(node.func, ast.Name) and node.func.id in vars_aliases)
                or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] == "vars")
            )
            if is_vars_call:
                if not node.args and not node.keywords:
                    dynamic.append({"line": node.lineno, "reason": "vars() 无参调用等价于 locals() 动态作用域访问"})
                    continue
                if node.args:
                    arg_chain = _attr_chain(node.args[0])
                    arg_root = _root_name_node(node.args[0])
                    if arg_root is not None and not _is_shadowed_by_param(arg_root, parent_of):
                        if arg_root.id in sp_names or arg_root.id in builtins_aliases or arg_root.id in importlib_aliases or arg_root.id in sys_aliases or (arg_chain and "sys" in arg_chain):
                            dynamic.append({"line": node.lineno, "reason": f"vars({'.'.join(arg_chain) if arg_chain else arg_root.id}) 动态访问成员"})
                            continue

            if isinstance(node.func, ast.Name) and node.func.id == "hasattr" and len(node.args) >= 1:
                arg_chain = _attr_chain(node.args[0])
                arg_root = _root_name_node(node.args[0])
                if (
                    arg_chain
                    and "__dict__" not in arg_chain
                    and arg_root is not None
                    and arg_root.id in sp_names
                    and not _is_shadowed_by_param(arg_root, parent_of)
                ):
                    direct_call_name_ids.add(id(arg_root))
                    continue
            if isinstance(node.func, ast.Name) and node.func.id in ("isinstance", "issubclass") and len(node.args) >= 2:
                type_arg = node.args[1]
                type_items = list(type_arg.elts) if isinstance(type_arg, ast.Tuple) else [type_arg]
                for item in type_items:
                    ic = _attr_chain(item)
                    ir = _root_name_node(item)
                    if (
                        ic
                        and len(ic) >= 2
                        and "__dict__" not in ic
                        and ir is not None
                        and ir.id in sp_names
                        and not _is_shadowed_by_param(ir, parent_of)
                    ):
                        direct_call_name_ids.add(id(ir))
                continue

            if chain and len(chain) >= 2 and chain[0] in sp_names:
                dunder_seg = next((seg for seg in chain[1:] if len(seg) >= 4 and seg.startswith("__") and seg.endswith("__")), None)
                if dunder_seg is not None:
                    dynamic.append({"line": node.lineno, "reason": f"通过特殊属性 {dunder_seg} 访问 statspai 成员"})
                    continue
                calls.append({"name": chain[-1], "line": node.lineno})
                if root_func is not None:
                    direct_call_name_ids.add(id(root_func))
            elif isinstance(node.func, ast.Name) and node.func.id in fn_aliases:
                calls.append({"name": fn_aliases[node.func.id], "line": node.lineno})
                direct_call_name_ids.add(id(node.func))

    for node in ast.walk(tree):
        if not (isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)):
            continue
        if _is_shadowed_by_param(node, parent_of):
            continue
        if node.id in sp_names:
            if id(node) in direct_call_name_ids:
                continue
            p = parent_of.get(id(node))
            if isinstance(p, ast.Attribute) and p.attr in ("__version__", "__name__", "__package__", "__file__"):
                continue
            dynamic.append({"line": node.lineno, "reason": f"statspai 符号 {node.id} 存在非直接调用引用"})
        elif node.id in meta_names:
            if id(node) in direct_meta_name_ids:
                continue
            dynamic.append({"line": node.lineno, "reason": f"元导入符号 {node.id} 存在非直接调用引用"})


def scan_statspai_calls(files: list[Path]) -> dict[str, Any]:
    """纯 stdlib AST 扫描脚本中的 StatsPAI 调用与动态规避模式（fail-closed）。"""
    calls: list[dict[str, Any]] = []
    dynamic: list[dict[str, Any]] = []

    for path in files:
        try:
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path))
        except (OSError, UnicodeDecodeError, SyntaxError) as error:
            dynamic.append({
                "line": getattr(error, "lineno", 1) or 1,
                "reason": f"脚本无法解析（{type(error).__name__}）",
            })
            continue
        _scan_statspai_tree(tree, calls, dynamic)

    return {"calls": calls, "dynamic": dynamic}


_AST_POINT_STOCH_PKGS = frozenset({"doubleml", "econml", "pymc", "cmdstanpy", "numpyro", "emcee"})
_AST_POINT_STOCH_STATSPAI = frozenset({
    "dml", "dml_did", "dml_panel", "dynamic_dml", "bayes_dml", "dml_model_averaging", "model_averaging_dml",
    "DoubleML", "DoubleMLPLR", "DoubleMLIRM", "DoubleMLPLIV", "DoubleMLIIVM",
    "causal_forest", "CausalForest", "BayesianCausalForest", "did_forest", "iv_forest", "instrumental_forest",
    "lm_forest", "rd_forest", "quantile_forest", "regression_forest", "probability_forest", "survival_forest",
    "multi_arm_forest", "multi_regression_forest", "causal_policy_forest", "causal_survival_forest",
    "tune_causal_forest", "ri_test", "mcmc", "mc_synth",
})
_AST_POINT_STOCH_SKLEARN = frozenset({
    "RandomForestRegressor", "RandomForestClassifier", "ExtraTreesRegressor", "ExtraTreesClassifier",
    "BaggingRegressor", "BaggingClassifier",
})
_AST_SE_STOCH_STATSPAI = frozenset({
    "wild_cluster_bootstrap", "wild_cluster_boot", "subcluster_wild_bootstrap", "iv_wild_bootstrap",
    "bootstrap", "bayes_bootstrap", "two_step_bootstrap", "bootstrap_series", "bootstrap_edges",
    "synthdid_estimate", "gsynth", "mediate", "mediate_interventional", "mediate_paths", "iv_mediate",
})


def _scan_stochastic_script_calls(files: list[Path]) -> tuple[bool, bool]:
    """AST 核验脚本中真实导入并调用的随机估计器，严格区分点估计随机与仅 SE 随机。"""
    point_s, se_s = False, False
    for path in files:
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        except (OSError, UnicodeDecodeError, SyntaxError):
            continue
        parent_of: dict[int, ast.AST] = {}
        for parent in ast.walk(tree):
            for child in ast.iter_child_nodes(parent):
                parent_of[id(child)] = parent
        pt_mods, pt_fns, se_mods, se_fns = set(), set(), set(), set()
        sp_al, pf_al, sk_al, sk_ens_al, sc_st_al, arch_al = set(), set(), set(), set(), set(), set()
        for n in ast.walk(tree):
            if isinstance(n, ast.Import):
                for a in n.names:
                    nm, b = a.name, a.asname or a.name.split(".")[0]
                    top = nm.split(".")[0]
                    if top in _AST_POINT_STOCH_PKGS:
                        pt_mods.add(b)
                    elif nm == "statspai" or nm.startswith("statspai."):
                        sp_al.add(b)
                    elif nm == "pyfixest" or nm.startswith("pyfixest."):
                        pf_al.add(b)
                    elif nm == "sklearn":
                        sk_al.add(b)
                    elif nm == "sklearn.ensemble":
                        sk_ens_al.add(b)
                    elif nm == "scipy.stats":
                        sc_st_al.add(b)
                    elif nm == "arch.bootstrap":
                        (se_mods if a.asname else arch_al).add(b)
                    elif nm == "arch":
                        arch_al.add(b)
            elif isinstance(n, ast.ImportFrom):
                mod = n.module or ""
                top = mod.split(".")[0]
                for a in n.names:
                    if a.name == "*":
                        continue
                    b = a.asname or a.name
                    if top in _AST_POINT_STOCH_PKGS:
                        pt_fns.add(b)
                    elif top == "statspai":
                        if a.name in _AST_POINT_STOCH_STATSPAI:
                            pt_fns.add(b)
                        elif a.name in _AST_SE_STOCH_STATSPAI:
                            se_fns.add(b)
                    elif mod == "sklearn" and a.name == "ensemble":
                        sk_ens_al.add(b)
                    elif mod == "sklearn.ensemble" and a.name in _AST_POINT_STOCH_SKLEARN:
                        pt_fns.add(b)
                    elif top == "pyfixest" and a.name == "wildboottest":
                        se_fns.add(b)
                    elif mod == "scipy" and a.name == "stats":
                        sc_st_al.add(b)
                    elif mod == "scipy.stats" and a.name == "bootstrap":
                        se_fns.add(b)
                    elif mod == "arch" and a.name == "bootstrap":
                        se_mods.add(b)
                    elif mod == "arch.bootstrap" or mod.startswith("arch.bootstrap."):
                        se_fns.add(b)
        for n in ast.walk(tree):
            if not isinstance(n, ast.Call):
                continue
            root_fn = _root_name_node(n.func)
            if root_fn is not None and _is_shadowed_by_param(root_fn, parent_of):
                continue
            ch = _attr_chain(n.func)
            if not ch:
                continue
            if len(ch) == 1:
                if ch[0] in pt_fns:
                    point_s = True
                elif ch[0] in se_fns:
                    se_s = True
            elif (
                ch[0] in pt_mods
                or (ch[0] in sp_al and ch[-1] in _AST_POINT_STOCH_STATSPAI)
                or (ch[0] in sk_ens_al and ch[-1] in _AST_POINT_STOCH_SKLEARN)
                or (ch[0] in sk_al and len(ch) >= 3 and ch[1] == "ensemble" and ch[-1] in _AST_POINT_STOCH_SKLEARN)
            ):
                point_s = True
            elif (
                ch[0] in se_mods
                or (ch[0] in sp_al and ch[-1] in _AST_SE_STOCH_STATSPAI)
                or (ch[0] in pf_al and ch[-1] == "wildboottest")
                or (ch[0] in sc_st_al and ch[-1] == "bootstrap")
                or (ch[0] in arch_al and "bootstrap" in ch[1:-1])
            ):
                se_s = True
    return point_s, point_s or se_s
