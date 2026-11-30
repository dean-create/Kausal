# S09 C 帧封包基础（尚未接缓存主线）

新增engine materialized_frame.py/test_materialized_frame.py，API freeze_materialized_frame(frame,components)与read_materialized_frame(raw,*,expected_sha256,expected_proof)。完整dtype/值/顺序/多来源proof；复用verification_sample严格cell codec，64MiB/512列/无名标准RangeIndex，支持空帧。unsupported/坏包明确抛EngineError，不pickle或授执行权。

原红保留；author33方法/161子例相关通过，Root新文件10方法/77子例通过，独审3方法通过。五类同N改值/dtype/来源/顺序负控、错调用方proof/sha、恶意rows在分配前拒，nullable大整数/前导零/时区/NaN/-0实际roundtrip。0fit/Native/Provider/owner；纯函数没有文件I/O。

源码SHA982dbc81…0f6/test74e28d5a…df1，CAS与主树新gate在.cache/s09-frame-packet-main-20261116；原红/完整SHA/author相关日志在.cache/s09-frame-packet-20261116，独审在.cache/s09-comparison-review-20261116。模块被默认managed-code inventory包含，改变新执行摘要；旧固定代码和原记录保留。

本片没有cache key/可信私有索引/读写清单/restore skip/_step调用计数，不声称已命中缓存或完整S09 C完成。下一片接这些能力，坏包miss与已准入后篡改拒绝必须分清；旁证不改变现有严格preview语义。

skills：test-driven-development、verification-before-completion；subagents：s09_frame_packet、s09_comparison_review；无MCP。
