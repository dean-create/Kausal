# S03a2 主工作树集成：局部通过，整体未通过

Gateway v2五目标、Web v3九目标经独审后按before/after SHA精确接入；补丁、作者/独审报告、应用清单与实际命令均同目录保存。Root原contract/API/store代次修复另见s03a-web-files-20261114。

- Root定向Gateway新两文件＋全部Web测试104通过/902断言；Gateway strict、Web类型及构建exit0。
- 完整裸路径`bun test packages apps/gateway`实际708pass/77fail/1error、447.081秒，1159相关源0漂移；没有标绿或提交发布。该命令误收历史证据副本53项打印失败及一个mutant加载错误；实际主目录打印23失败（压缩3、launcher构建/连锁20）。后续正式门禁使用显式`./packages ./apps/gateway`并核发现清单；原失败保留，不以缩范围隐藏真实失败。
- 旧隔离基线也有相同20构建错误；首因Bun.build读取普通fflate文件EISDIR，尚未找到最小根因。压缩单独9/65通过，仅未复现，不称修复。
- Root Ego实际主树：上传公开CSV两张，画像50/48行，选x后只有x列分布；375px当前可见画像48×3、scrollWidth=375，无横向溢出。截图manual-375-settled.png已人工查看；早期pending/动画中间态保留，不拿它们冒充最终。TaskSpace29已finish；专属server正常退出，manual-server-closed.json模型请求0。
- Root实际CSV/Excel/xlsm浅色21/21（38.899秒）、深色21/21（21.492秒），各源前后0漂移，未确认409/确认后ready、前导零、键盘375/无横滚/axe均过，模型0。实际命令/白名单env/截图见actual-browser-*与data-profile-*，不代替完整Gate。

三类对抗：迟到job/错文件代次不进入当前卡，active exec仍在时禁止删除工作区；未确认Excel/畸形hash/坏JSON/路径真正拒绝；sample n/N与未认证来源不提升，百万级计数精确。这些定向/独审证据已保存；既有reader的unsafe整数合并仍为明确未关闭问题，见相邻s03a-integer-precision-20261114。

本轮无真实Provider、私有基线、真实owner、凭据读取、依赖安装或commit/push。S00–S12 Goal仍active。
