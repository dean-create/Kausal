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
    cur: ast.AST | None = parent_of.get(id(node))
    while cur is not None:
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            if node.id in _func_param_names(cur):
                return True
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
                elif name == "builtins":
                    builtins_aliases.add(local)
                elif name == "sys":
                    sys_aliases.add(local)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod == "statspai" or mod.startswith("statspai."):
                for alias in node.names:
                    if alias.name == "*":
                        dynamic.append({"line": node.lineno, "reason": "from statspai import * 动态导入"})
                        continue
                    local = alias.asname or alias.name
                    fn_aliases[local] = alias.name
            elif mod == "importlib":
                for alias in node.names:
                    if alias.name == "import_module":
                        import_module_aliases.add(alias.asname or alias.name)
            elif mod == "builtins":
                for alias in node.names:
                    local = alias.asname or alias.name
                    if alias.name == "__import__":
                        dunder_imp_aliases.add(local)
                    elif alias.name in ("exec", "eval", "compile"):
                        exec_aliases.add(local)
            elif mod == "sys":
                for alias in node.names:
                    if alias.name == "modules":
                        sys_modules_aliases.add(alias.asname or alias.name)

    sp_names = set(mod_aliases) | set(fn_aliases)
    meta_names = builtins_aliases | importlib_aliases | import_module_aliases | dunder_imp_aliases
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

    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id == "__builtins__" and isinstance(node.ctx, ast.Load):
            if not _is_shadowed_by_param(node, parent_of):
                dynamic.append({"line": node.lineno, "reason": "访问 __builtins__ 动态入口"})
        elif isinstance(node, ast.Subscript):
            if _is_sys_modules_expr(node.value):
                dynamic.append({"line": node.lineno, "reason": "通过 sys.modules[...] 动态访问模块"})
        elif isinstance(node, ast.Attribute) and node.attr == "__dict__":
            root = _root_name_node(node.value)
            if root is not None and not _is_shadowed_by_param(root, parent_of):
                if root.id in builtins_aliases or root.id in importlib_aliases:
                    dynamic.append({"line": node.lineno, "reason": f"通过 {root.id}.__dict__ 动态访问成员"})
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

            is_dunder_imp = (
                (isinstance(node.func, ast.Name) and node.func.id in dunder_imp_aliases)
                or (chain and len(chain) == 2 and chain[0] in builtins_aliases and chain[1] == "__import__")
            )
            is_importlib_imp = (
                (isinstance(node.func, ast.Name) and node.func.id in import_module_aliases)
                or (chain and len(chain) == 2 and chain[0] in importlib_aliases and chain[1] == "import_module")
            )
            if is_dunder_imp or is_importlib_imp:
                if root_func is not None:
                    direct_meta_name_ids.add(id(root_func))
                imp_kind = "import_module" if is_importlib_imp else "__import__"
                arg0 = node.args[0] if node.args else None
                if not isinstance(arg0, ast.Constant) or not isinstance(arg0.value, str):
                    dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 非常量动态导入"})
                elif arg0.value.startswith("statspai") or arg0.value in ("importlib", "builtins"):
                    dynamic.append({"line": node.lineno, "reason": f"{imp_kind} 动态导入 {arg0.value}"})
                continue

            if isinstance(node.func, ast.Name) and node.func.id == "getattr" and node.args:
                arg_chain = _attr_chain(node.args[0])
                arg_root = _root_name_node(node.args[0])
                if arg_chain and arg_root is not None and not _is_shadowed_by_param(arg_root, parent_of):
                    if arg_chain[0] in sp_names:
                        attr_arg = node.args[1] if len(node.args) >= 2 else None
                        if (
                            len(arg_chain) == 1
                            and not node.keywords
                            and isinstance(attr_arg, ast.Constant)
                            and isinstance(attr_arg.value, str)
                            and attr_arg.value in ("__version__", "__name__", "__package__", "__file__")
                        ):
                            direct_call_name_ids.add(id(arg_root))
                            continue
                        dynamic.append({"line": node.lineno, "reason": "getattr 访问 statspai 成员"})
                        continue
                    if arg_chain[0] in builtins_aliases or arg_chain[0] in importlib_aliases:
                        direct_meta_name_ids.add(id(arg_root))
                        dynamic.append({"line": node.lineno, "reason": f"getattr 访问 {arg_chain[0]} 成员"})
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
                if "__dict__" in chain:
                    dynamic.append({"line": node.lineno, "reason": "通过 __dict__ 访问 statspai 成员"})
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
