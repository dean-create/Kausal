# 真实旧v1公开合成夹具

这两份JSON由改LM提取前的真实save_result producer生成，版本1。源SHA：
f43c8cf62d10a0c516adcc04b14ded5992126b59e613c66d9d9bd82b52947e72。
它已含a2a Pyfixest修复，不含本LM修改；不是手写的新schema夹具。

原生成脚本位置在本机历史缓存 `killstata_harness/.cache/s04a2b-lm-observe-hiwt_tij/observe.py`（未随公开仓库分发），
固定seed20261113，48行8实体×6期，锁定linearmodels7.0；仅公开合成数据。
原CSV和实际对象观察留同目录legacy-v1/及observations.json，不给读取器增加CSV路径。

- panel_named_twoway.json：旧producer遗漏FE并将分组记未知；SHA256
  91f83a95ca3724413cf7e19b9eaa8173a8b0b8ac759f7207c3ea1202c52e478f。
- iv_twoway.json：旧producer把实际8/6二维展平为匿名单维8；SHA256
  5ebe90914ef4dfbcdfdebd24f6a7fbd57a19e74fa8160280425a0f032a8fd29a。

读取旧文件须原样保留这些历史字段，legacy=true、provenance_verified=false；
不回写、不以新提取器“纠正”历史事实，不据这些旧数字认证研究正确性。

duplicate-empty-labels.json/.csv由更早的真实v1 producer f2ad343db00e4059db789a7c37488f9f3d80df30ec6c156c71cb0b266d46888c
生成，公开合成Statsmodels秩亏OLS保留名称["", "x", "x"]。JSON SHA256
6815d1a9a52ebca24ec2e7c726f5d615e1c46e22874cee43db03003376f71d8e，CSV SHA256
924d637c9537daa3bf6ba391cc9dd0f1c8b49471c3685c20cae219094f7e7cea。
实际生成记录见evals/report-evidence/s04a2-object-probe-20261113/legacy-v1-fixture.json；
读取不得重写或补来源，新v2 writer则应拒绝这类空/重复标签。
