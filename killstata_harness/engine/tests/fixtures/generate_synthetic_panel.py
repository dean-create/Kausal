"""确定生成可公开的两表面板；不读取任何用户数据或外部文件。"""
from __future__ import annotations

import argparse
import csv
from decimal import Decimal
from fractions import Fraction
from pathlib import Path


def decimal(value: Fraction) -> str:
    return format(Decimal(value.numerator) / Decimal(value.denominator), ".6f")


def generate(output_dir: Path) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    predictors = []
    outcomes = []
    for unit in range(8):
        a = 2 * unit - 7
        c = a * a - 21
        for period in range(6):
            b = 2 * period - 5
            x = Fraction(3 * unit, 2) + Fraction(7 * period, 10) + Fraction(a * b, 4)
            residual = Fraction(c * b, 40)
            y = 100 + Fraction(5, 2) * x + 4 * unit + Fraction(period * period, 2) + residual
            key = (f"U{unit + 1:04d}", 2015 + period)
            predictors.append((*key, decimal(x)))
            outcomes.append((*key, decimal(y)))
    outcomes.extend([("U9999", 2015, "900.000000"), ("U9999", 2016, "901.000000")])
    for filename, header, rows in (
        ("synthetic_panel_predictors.csv", ("unit_id", "year", "x"), predictors),
        ("synthetic_panel_outcomes.csv", ("unit_id", "year", "y"), outcomes),
    ):
        with (output_dir / filename).open("w", encoding="utf-8", newline="") as file:
            writer = csv.writer(file, lineterminator="\n")
            writer.writerow(header)
            writer.writerows(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output_dir", type=Path, help="写出两份合成 CSV 的目录")
    generate(parser.parse_args().output_dir)
