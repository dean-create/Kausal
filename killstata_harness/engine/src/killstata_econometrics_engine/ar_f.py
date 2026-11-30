"""同方差经典 AR-F 的数值置信集；不认证样本来源、执行权限或识别假设。"""
from fractions import Fraction
import math

import numpy as np
from scipy import stats

from .errors import EngineError


_REL = 128 * np.finfo(np.float64).eps


def _unavailable():
    raise EngineError("ARCI_NUMERIC_UNAVAILABLE", "当前数据的 AR-F 置信集无法可靠计算。")


def _invalid(field):
    raise EngineError("INVALID_ARGUMENT", "AR-F 仅接受四个等长的一维有限数值数组、n>3 和 alpha=0.05。", field=field)


def _rank_invalid():
    raise EngineError("DESIGN_MATRIX_RANK_DEFICIENT", "AR-F 的常数、控制变量和工具变量必须满秩。")


def _vector(value, field):
    if np.ma.isMaskedArray(value): _invalid(field)
    try:
        raw = np.asarray(value, dtype=object)
        if raw.ndim != 1 or any(isinstance(v, (bool, np.bool_)) or not isinstance(v, (int, float, np.integer, np.floating)) for v in raw):
            _invalid(field)
        result = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError, OverflowError):
        _invalid(field)
    if not np.isfinite(result).all(): _invalid(field)
    if any(isinstance(v, (int, np.integer)) and int(v) != int(converted) for v, converted in zip(raw, result)):
        _unavailable()
    return result


def _center_scaled(value):
    centered = value - value[0]
    scale = math.hypot(*centered)
    if not math.isfinite(scale): _unavailable()
    return (centered / scale, scale) if scale else (centered, 1.)


def _exact_control_span(value, w):
    # 仅在近零分支证明输入浮点数的精确线性关系，不把小残差当作零。
    if np.all(value == value[0]): return True
    pivot = int(np.flatnonzero(w != w[0])[0])
    w0, v0 = Fraction(float(w[0])), Fraction(float(value[0]))
    slope = (Fraction(float(value[pivot])) - v0) / (Fraction(float(w[pivot])) - w0)
    return all(Fraction(float(v)) - v0 == slope * (Fraction(float(control)) - w0) for v, control in zip(value, w))


def _dot(left, right, left_error, right_error):
    nl, nr = float(np.linalg.norm(left)), float(np.linalg.norm(right))
    return (float(left @ right), _REL * nl * nr + left_error * nr + right_error * nl + left_error * right_error)


def _multiply(left, right):
    a, ea = left; b, eb = right; value = a * b
    return value, abs(a) * eb + abs(b) * ea + ea * eb + _REL * abs(value)


def _subtract(left, right):
    a, ea = left; b, eb = right
    return a - b, ea + eb + _REL * (abs(a) + abs(b))


def _certain_nonzero(value):
    number, error = value
    if not math.isfinite(number) or not math.isfinite(error) or abs(number) <= error: _unavailable()


def _interval(lower, upper):
    if any(v is not None and not math.isfinite(v) for v in (lower, upper)): _unavailable()
    return {"lower": None if lower is None else float(lower), "upper": None if upper is None else float(upper),
            "lowerClosed": lower is not None, "upperClosed": upper is not None}


def _solve_quadratic(a, b, c):
    """已知精确系数的 h<=0；数据层先检查误差预算与 F 的定义域。"""
    if not all(math.isfinite(v) for v in (a, b, c)): _unavailable()
    if a == 0:
        if b == 0: return [_interval(None, None)] if c <= 0 else []
        root = -c / b
        return [_interval(None, root)] if b > 0 else [_interval(root, None)]
    discriminant = b * b - 4 * a * c
    if not math.isfinite(discriminant): _unavailable()
    if discriminant < 0: return [_interval(None, None)] if a < 0 else []
    if discriminant == 0:
        root = -b / (2 * a)
        return [_interval(None, None)] if a < 0 else [_interval(root, root)]
    q = -.5 * (b + math.copysign(math.sqrt(discriminant), b))
    lower, upper = sorted((q / a, c / q))
    if not lower < upper: _unavailable()
    return [_interval(lower, upper)] if a > 0 else [_interval(None, lower), _interval(upper, None)]


def ar_f_confidence_set(y, x, z, w, *, alpha=.05) -> dict:
    """一个工具、一个控制、带截距；完整非拒绝集合，所有输入行保持不变。"""
    if isinstance(alpha, (bool, np.bool_)) or not isinstance(alpha, (int, float, np.integer, np.floating)) or alpha != .05:
        _invalid("alpha")
    y, x, z, w = (_vector(value, field) for value, field in zip((y, x, z, w), ("y", "x", "z", "w")))
    nobs = len(y)
    if nobs <= 3 or any(len(value) != nobs for value in (x, z, w)): _invalid("data")
    if np.all(w == w[0]) or np.all(z == z[0]): _rank_invalid()
    try:
        with np.errstate(over="raise", invalid="raise", divide="raise"):
            ys, y_scale = _center_scaled(y); xs, x_scale = _center_scaled(x)
            ws, _ = _center_scaled(w); zs, _ = _center_scaled(z)
            controls = np.column_stack((np.ones(nobs) / math.sqrt(nobs), ws))
            q, _ = np.linalg.qr(controls, mode="reduced")
            yt, xt, zt = (value - q @ (q.T @ value) for value in (ys, xs, zs))
            projection_error = 2 * _REL
            znorm = float(np.linalg.norm(zt))
            if znorm <= projection_error:
                if _exact_control_span(z, w): _rank_invalid()
                _unavailable()
            zt /= znorm
            z_error = _REL + 2 * projection_error / (znorm - projection_error)
            x_error = projection_error
            if float(np.linalg.norm(xt)) <= projection_error:
                if not _exact_control_span(x, w): _unavailable()
                xt = np.zeros(nobs); x_error = 0.
            if float(np.linalg.norm(yt)) <= projection_error: _unavailable()
            xx = _dot(xt, xt, x_error, x_error)
            xy = _dot(xt, yt, x_error, projection_error)
            yy = _dot(yt, yt, projection_error, projection_error)
            zx = _dot(zt, xt, z_error, x_error)
            zy = _dot(zt, yt, z_error, projection_error)
            zz = _dot(zt, zt, z_error, z_error)
            if xx[0] != 0:
                # 检查 M_W(y-beta*x) 是否可能为零。M_[W,z] 的零 RSS 极点可明确拒绝。
                gram = _subtract(_multiply(xx, yy), _multiply(xy, xy))
                if gram[0] <= gram[1]: _unavailable()
            dfd = nobs - 3; critical = float(stats.f.ppf(1 - float(alpha), 1, dfd))
            if not math.isfinite(critical) or critical <= 0: _unavailable()
            factor = (dfd + critical, _REL * (dfd + critical))
            cutoff = (critical, _REL * critical)
            a = _subtract(_multiply(factor, _multiply(zx, zx)), _multiply(cutoff, _multiply(zz, xx)))
            b0 = _subtract(_multiply(factor, _multiply(zx, zy)), _multiply(cutoff, _multiply(zz, xy)))
            b = (-2 * b0[0], 2 * b0[1])
            c = _subtract(_multiply(factor, _multiply(zy, zy)), _multiply(cutoff, _multiply(zz, yy)))
            if a == (0., 0.):
                if b != (0., 0.): _certain_nonzero(b)
                else: _certain_nonzero(c)
            else:
                _certain_nonzero(a)
                discriminant = _subtract(_multiply(b, b), _multiply((4 * a[0], 4 * a[1]), c))
                _certain_nonzero(discriminant)
            intervals = _solve_quadratic(a[0], b[0], c[0])
            finite_bounds = [item[key] for item in intervals for key in ("lower", "upper") if item[key] is not None]
            if finite_bounds:
                ratio = y_scale / x_scale
                if not math.isfinite(ratio) or ratio <= 0: _unavailable()
                for item in intervals:
                    for key in ("lower", "upper"):
                        root = item[key]
                        if root is not None:
                            residual = (a[0] * root + b[0]) * root + c[0]
                            error = a[1] * root ** 2 + b[1] * abs(root) + c[1] + _REL * (abs(a[0]) * root ** 2 + abs(b[0]) * abs(root) + abs(c[0]))
                            if not math.isfinite(error) or abs(residual) > error: _unavailable()
                            endpoint = root * ratio
                            if not math.isfinite(endpoint) or root != 0 and endpoint == 0: _unavailable()
                            item[key] = float(endpoint)
                if len(finite_bounds) == 2:
                    transformed = [item[key] for item in intervals for key in ("lower", "upper") if item[key] is not None]
                    if finite_bounds[0] != finite_bounds[1] and not transformed[0] < transformed[1]: _unavailable()
    except (np.linalg.LinAlgError, FloatingPointError, OverflowError, ZeroDivisionError):
        _unavailable()
    return {"schema": "killstata_ar_f_result", "version": 1, "nobs": nobs, "alpha": .05, "dfn": 1, "dfd": nobs - 3,
            "confidenceSet": {"intervals": intervals}}
