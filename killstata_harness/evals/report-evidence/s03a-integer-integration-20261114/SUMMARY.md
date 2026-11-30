# S03a3 精度修复已接主树；整体Goal未完成

15个目标按三个固定补丁串行精确接入：Reader v2三目标、Profile v2两目标、wire v2十目标。完整before/after SHA与补丁在*-actual-apply.json、*-applied.patch；原始source/table保持，旧缓存未覆盖。

实际主树：Python定向51/109subtests（8.353秒）；Gateway真实HTTP＋Web定向38/702断言（11.652秒）；Gateway strict/Web types/build exit0；浅色实际浏览器25/25（18.322秒），含公开CSV、合成Excel/xlsm、未确认409、读取确认、相邻大整数完整显示/JSON极值/unique2且duplicate0、375px键盘/无横滚/axe。15目标后核0漂移，无真实Provider/owner/私有基线；原实测命令及白名单env见actual-*.json/log。

行为：整数与NA直接Int64；无损数值类型不适用的风险列透明保留原token与精度原因；profile schema2/calculator2.0.0/新派生缓存，unsafe整数通过规范十进制字符串传输；min/max来自原生值，分位数/均值/标准差明确float64近似。旧profile-v1不冒充当前ready；HTTP任务封套仍1；研究来源仍unverified，不授单位/样本/处理权限。

三类对抗已证：
1. 相邻整数、Int64正负端/NA/.0/科学写法/混合风险列不合并；独审另发现2^52附近小数被吞，原三例/作者四例红后仅补一条判别关闭。Reader作者109/206，Python最终组合独审140/452，原件保留。
2. 复合键示例按列取原生值，避免整行升float；规范标签、Unicode数字、裸unsafe、越界/超长、坏降级原因在Python/Gateway/Web真正拒绝，近似大统计量仍允许。wire独审35/377/strict0，两项变异真实业务红。
3. 旧缓存不借新版本、列筛选保本列降级说明且省无关原值；v2 fixture从真实引擎生成，对照旧统计/范围全部同值，独审只六处预期规则/hash差异。源和旧cache字节不改。

证据边界：pre-final-public-reader-v1记录570/1195subtests/209warnings、97源0漂移（230.387秒），它发生在Reader最后一条小数判别之前，不能称当前15目标的整套公开门禁。最终版本已做上述定向/独审/HTTP/Web，没有重复全套；原完整Gateway主目录23项失败仍开放，本片未重跑或标绿。旧副本缺scripts/ui-strings导致的一次103/1＋module error保在作者cache/web-run，已补精确资产，不冒称产品回归。

用户最新Goal要求优先开发、避免小问题反复扩测；本片收口，继续S04b1a纯快照与1b工作区启动接线。未commit/push/发布，S00–S12 Goal active。
