# C1a 单 PID facts 极窄独审

- 无新 finding；仅两个 kernel-mock 场景，不重作者28或Root真实采样，停止扩审。只写本目录，主树未改。
- 生产 SHA `0abf757f3824a19c136ab4c6df0d69dfb37903491ff751994b7dc925c13c6579`，作者测试 SHA `08733302f4d47a8613ce63f03ee45d58bacd71fcd94e794297ecc5e354a854c9`。两源运行前/后/交接时匹配 MAIN-PINS；FINAL-PINS.json 三项 true。
- SDK 五个已冻结头 SHA 实际核对；只读 libproc.h、proc_info.h、resource.h、mach_time.h 定义。独立 fixture 按官方布局的字节偏移构造 BSD136/rusage96/timebase8，不复用生产 Structure 填字段。
- 命令：`python3 -E -S -B .cache/s12-process-sample-review-20261116/independent.py`；2 tests / 0 failures / 0 errors，exit0，单一开发 Python 进程。

1. SDK 原始 buffer / 误源 / 精度：实际生产 loader 仅接 fake CDLL，检查 int/int/uint64/void*/int 与 rusage void** 参数、restype、use_errno；按 timebase→clock→BSD→rusage→rusage→BSD→clock 调用同一合成 PID。
   - user/system 都 >2^63，以125/3合并后向下取整得 `768614336404564651833`；断言不等于原 ticks，也不等于先各自取整再求和。
   - 其它 rusage counters 都写 UINT64_MAX；ruid/svuid 与 pbi_uid 不同，BSD name/comm/UUID 写 PRIVATE；结果仍只取 user/system 与 pbi_uid，闭11键无私文，大整数均十进制 string。
2. 身份故障：BSD 前后全部一致、两个 CPU 分量上涨，但第二次 rusage start_abstime 改变；实际返回 unavailable/identity_changed，ppid/uid/startKey/cpu/monotonic 全 null，保留合法 pid，无部分 facts 或私文。

三种可能出错方式及证据：SDK ABI/字段来源误位→独立原始字节与函数签名正控；125/3单位/逐分量舍入错误→大整数 oracle；身份变化后泄出部分成功事实→第二场实际拒绝且闭 schema 清空。
仅源码核对、未另执行：BSD tuple 的 pid/ppid/pbi_uid/start 前后比较；其它 unexpected native 异常统一 kernel_read_unavailable，加载异常为 libproc_unavailable。原作者其他拒错绿例未重复。
证据：independent.py、INDEPENDENT-1.log、OBSERVATIONS.json、RESULT.json、PINS-before/after.json、FINAL-PINS.json。
audit 真实 ctypes.dlopen=0；真实目标采样/信号/rlimit/Native/Provider/科研/owner-key/Source/holdout读取均0，无进程 cmdline/environ 读取。
Root 真实 self/dummy 采样是另一证据，本轮未读/重跑目标。startKey是微秒标识而非crypto身份；syscalls非原子，跨样本单调、原RPC/祖先/expectedStart核对仍归caller；facts不授ownership/kill/监督权限，C0 hard=false不变。
使用 skill：verification-before-completion；未调用 MCP 或新增 subagent。
