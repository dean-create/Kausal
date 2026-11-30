# S01b1 本地资产安装

范围：只安装可信清单对应的不可变资产，不激活版本、不准备Python、不访问模型。完整S01未完成。

- 初始8项因缺实现失败；最终独立10/0。与发行20、doctor3、临时数据根17、应用/运行时根19合并为69/0、292断言、33.56秒，见相邻s01-release-layout-20261113/green-integrated.log。
- Node消费者以PATH=/usr/bin:/bin实际安装成功，使用开发机Node，不依赖全局Bun。
- 可信原字节manifest SHA作为版本ID；源资产、暂存资产、已有版本均核验。损坏旧版保留、不覆盖。未占用用户数据、未写current.json。
- 三种可能失败：占研究目录、认领未知非空根、复用字节已变的manifest。三个隔离源码变异各产生1 fail，原源码hash不变，见mutations.json及日志。负例确实拒绝。
- s01_layout_review独立复审未发现须修问题，原发行metadata P2关闭；真实Node直接导入共享校验模块成功，错误可信SHA拒绝。
- typecheck新增本地dev依赖后，发行/doctor/launcher范围通过。初始4处类型报错保留于typecheck-red.log，修正ArrayBuffer视图及标准DOM异步迭代库。

过程限制：本地bun add曾打印加载.env。随后仅用自有合成目录验证：Bun1.3.14的install确实忽略--no-env-file，合成postinstall收到sentinel并exit7，见bun-dotenv-install-probe.json。没有输出真实密钥、没有模型调用；不能据此声称该次依赖安装未读取环境文件。后续安装在不含用户配置的隔离树中准备，不再依赖该flag隔离安装。

未验证：跨平台、下载/归档、Python bootstrap、升级/回退、普通用户完整启动；这些不由本地资产安装10绿替代。

## 后续集成（以本节与独立S01证据为准）

- runtime9/0（immutable-bytecode-green.log）；包含真实-I隔离解释器回归。第一次完整npm安装现场保留在cli-web-attempt1-bytecode/：health以-I忽略PYTHONDONTWRITEBYTECODE，向不可变engine写pyc，start再次校验时拒绝。真实回归先确认__pycache__存在而红；只给health加-B，随后真实校验及重复准备通过。原损坏版本未覆盖或删除。
- 运行/准备锁现记录starting/running/idle和实际进程组。独审真实Node父死子活红例证明原repair会放行两个Gateway；修后repair拒绝且锁保留，第二实例不启动；原子进程退出后才可修复。见orphan-run-reproduction/与independent-final/。
- activation4、locks6、args3、CLI基础3项定向绿色。完整Node startup15项在相邻s01-start-20261113/；真实Node/纯Z的EPERM错误已先红后修；Bun父FD3自身EPIPE差异用无项目探针对照确证，测试通过真实Node宿主覆盖产品消费端，没有给生产加无效规避。
- 独立归档21/0、96断言及真实约479MB资产→约200MB ZIP往返，见s01-archive-20261113/。单文件256MiB对当前Codex真实拒绝后调512MiB，未改总1GiB/条数4096/下载512MiB限制。
- 公开测试许可输入已复制为永久licenses/，保原字节和官方来源hash，测试不再依赖历史eval目录。公开测试子命令显式no-env-file，Bun install例外仍按前文隔离处理。
- 当前完整npm→新Python→浏览器复验在途，未据模块绿标S01完成。真实Provider0。
