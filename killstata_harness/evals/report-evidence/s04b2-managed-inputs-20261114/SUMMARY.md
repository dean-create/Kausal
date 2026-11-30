# S04b2 固定输入准备层

主树已接两个新增目标；精确补丁、目标 SHA、Root 命令与退出码见 integration.json，原日志见 targeted.log。Root实际 7 pass /0 fail /63断言（0.053s），作者 limited strict 0，独审10/88及limited strict0；独审源54份无漂移。

- 多源复制中改源或读法：定向用例与独立同尺寸rename实际拒绝，无private prepared发布。
- 伪造批准、错workspace、坏副本/清单：实际拒绝，不借live；逻辑别名与精确源/确认字节保留。
- 路径/链接/旧run覆盖：实际拒绝，原输入及旧run保留；0444不是OS隔离。

本模块只prepared，effectiveReadSHA仍null；合成有效OpenXML容器已核，尚不证明真实Excel解析。批准绑定、固定runner、completed回执和正式D3待接。首次git apply子目录忽略路径由目标SHA检测拦下，实际0 files；纠正为仓库根--directory后应用，见setup-note.txt。

作者缓存 .cache/s04b2-managed-input-snapshot-impl-20261114；独审 .cache/s04b2-managed-input-review-20261114。无Provider/Native/wholeGate/私有Excel/commit/push。
