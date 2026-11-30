"""沙箱里的 Python 进程自己给自己设 CPU 时间上限，挡住死循环。

仅当环境变量 KILLSTATA_PROCESS_CPU_S 设置时生效（Gateway 在沙箱的环境里设置它；引擎测试等其他场合不受影响）。
macOS 上 RLIMIT_AS/RLIMIT_DATA 设置后系统并不执行（实测申请 2GB 照样成功），所以内存上限不在这里，由 Gateway 的看门狗负责。
子进程继承这个上限，每个进程各自计算。
"""
import os

_s = os.environ.get("KILLSTATA_PROCESS_CPU_S")
if _s:
    try:
        import resource

        _n = int(_s)
        if _n > 0:
            _soft, _hard = resource.getrlimit(resource.RLIMIT_CPU)
            resource.setrlimit(resource.RLIMIT_CPU, (_n if _soft == resource.RLIM_INFINITY else min(_n, _soft), _hard))
    except Exception:  # noqa: BLE001  设不上就不设，不能因此让研究进程起不来
        pass
