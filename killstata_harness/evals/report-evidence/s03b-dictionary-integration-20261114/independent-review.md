# S03b HTTP/Web 独立组合审查

状态：独立审查完成，无剩余已证阻断。Web resync 生命周期 P2 已由作者最小修复，并以同一原例独立复核关闭。未改主树、候选或 contract。

## 固定输入

- Root HEAD：71d56ba82ecc959228708637109bf15b588662d3（混合 dirty 树，不能以 HEAD 代替文件 pin）。
- HTTP manifest：d43514fe84f41173500502617df7904269cec585a806c326353893b2e1797a40；patch：2828b13cd537c0972fc502ad4e545eaf3475caf1399051d874898616edb6553d。
- 最终 Web final2 manifest：1520889d45d04777c33f71d2f5649789ef15110c4b02579cfd523c55a522f843；patch：262d379b5637f667c7ab4187cf199d1e1eef1eb3d84a9169856873db43b6568e；9 目标在 frozen-web-final2。v1 清单三个既有目标 beforeSHA 误为 null 的原证保留，final2 已补齐。
- 独立逐 SHA 核对并复制组合：最终 Web 9 目标、HTTP 3 目标与 Root 公共 DTO/事实源依赖均匹配，详见 final2-pin-verification.json、combined-pins.json、prepare.py；node_modules 只读链接。最终 store aa954ec1…d2af、组件 31a546be…a4f9。

## 发现

已关闭 P2：SSE 明确 resync 表示事件缓冲缺口或 Worker 换代，但 store 只 refreshState，文件与字典两套 fresh getter 都未失效。已有干净 DataDictionary 卡的 effect 不会再取当前说明，已有脏稿也不标旧；另一客户端在 gap 期间保存后，界面可一直保留旧说明。HTTP expectedBinding/revision CAS 仍拒绝旧版本写入，未证实误写。作者修复仅在 resync/重连失效字典资源，不动文件画像；store 最终 SHA aa954ec12c2bb6c0dd7759d1bb15bdd540386efe089b94269819aef026bcd2af。独立复核 afterResync=false、fileCalls=1、files=1，旧 revision/digest 已清除，退出 0（resync-final-boundary-green.log/json）。原 store 字节保 before-fix/store.ts。

独立单边界 fixture：source/apps/web/test/fixtures/dictionary-resync.ts。最终断言只要求 resync 后实际 isCurrentDictionaryGeneration 返回 false（该 getter 包含文件代次检查），不要求采用哪种失效实现；普通重连可依赖完整 replay，只有观测不作断言。原 pin 实际 afterResync=true、files=1、dictionary=1、fileCalls=1、stateCalls=3，退出 1，见 resync-final-boundary-red.log/json。最初因审查副本缺 apps/web/node_modules 的 React 失败只算复制环境错误，原始日志另存；补只读链接后才获得业务原红。

## 其他审查与已有证据

- HTTP owned 全列 ready 绑定；旧 job/源/读法冲突拒绝。显式提交关系核对另一表当前来源；GET 和 PUT 省略关系保留原历史 binding，不重授确认。成功只发 metadata dictionary.changed，不触发 files.changed 或画像重算。
- Web 七角色、1–3 列映射、部分字段 null/[]/unknown、保存前后 SSE metadata、另一写者更高 revision、脏稿持久槽和历史关系重核路径均已读；正文经 React 字符串显示，无新增 system/权限入口。模型 proposal/native 定点读回未接。
- 已独立读取 HTTP 作者最终原日志：9/0/274，4.296 秒；strict 退出 0，0.870 秒；7 源 0 漂移。精确 argv/cwd/白名单 env 在作者 evidence/verification.json。本审查不重复真实 Codex 画像套件，也不将作者运行表述为独立重跑。
- 已独立读取 Web 作者最终完整运行原日志：浅深各 20/20，11.559/11.474 秒，107 生产源 0 漂移、模型 0；五个最终生产目标与 browser-source-before.json 逐 SHA 匹配（browser-production-pins.json）。准确 argv/白名单 env 在作者 .evidence/browser-{light,dark}.json。final2 的 e2e 后改仅滚到表单截图与 ready-label 等待 90s→10s，未重跑完整套件，生产字节相同。
- 独立目视 dictionary-form-visual-{light,dark}.json.png：375px 页内的表单元素可见，四个语义字段、七角色、关系按钮和未知文案均未横向裁断。作者只补拍元素浅深各一次，3.136/3.072 秒、107 源 0 漂移；不将元素图外推为完整页面视觉验收。

## 三种失败方式与边界

1. A→B→A/迟到 PUT/SSE/事件 gap 覆盖或遗漏草稿：源码按 workspace epoch + files/dictionary 代次核对，作者唯一浏览器脚本含旧 200 被更高 SSE 抢先的双列草稿；独立 resync 原红后，同例复核退出 0，已关闭。
2. 他表换源借旧实体确认：显式 relation await 后逐源 stamp 复核，历史 GET/省略保存保原 binding；HTTP 作者实际换主/他表/读法与 await 中换源均拒绝。关系文字不授 merge 权限。
3. 伪造 actor、坏输入、删除或注入泄漏：严格 body/query 与原 Host/Origin/session；未确认 Excel 409，await 删除 404 不复建，坏历史有限 503。HTTP 作者原始负控均拒绝；Web React 只显示文本，未运行模型。

未验：真实 Provider、owner/token、私有 Excel、整套旧门禁、Native 定点读回/模型提案、科学正确性。未安装、commit、push 或发布。

使用 skills：requesting-code-review、verification-before-completion、systematic-debugging。未再派 subagent。
