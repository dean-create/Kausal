# S04b2 冻结交付一致性首cut已接

三目标patch e03ac3b3…40745按SHA精确接入：delivery339e0962…201ee/repro44052f77…b9c80/newtest1a578453…dae49。先freeze全部requested/entry/support，再assess(snapshotW)、reproduce(snapshotW)；w.root账本/results与inputs仍原工作区事实源。64KiB同FD read/write/hash，源变动/替换/链接或短写失败拒绝，目标/manifest独占、仅清本次owned失败目录，不改旧交付/原outputs。

Root实际主树8/81/0（0.18s），三目标后核0漂移。作者一次相关57/302/0、strict0；独审新增8+独立4=12/103/0、strict0，1175共享资产一致。真实Python受控对照旧生产执行B:B:raw，冻结候选执行A:A:raw，原红/独立证据在报告；不是静态风险宣称修复。

三类反例：核对/冻结/live变化不换版本；同FD inode替换/partial write/执行位/路径拒绝且保原；预存交付目录collision/失败不覆盖旧manifest。独审初strict副本缺nested fflate链接保原后补同只读依赖，仅strict续跑，不算产品修复。

边界：输入仍live、运行目录finally仍原清理、未生成私有managed run完成回执；当前metadata matcher仍旧宽松逻辑，来源/科学verification不升级。此cut不完成D3或S04b2，不把普通复现当来源认证；无Provider/owner/private数据/commit/push。下一固定输入prepared层与结构化执行/可信runner继续。
