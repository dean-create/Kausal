# 锁定0.166目录字段兼容探针

只使用127.0.0.1假上游，每例独立CODEX_HOME与ephemeral thread。9例均完成短答，各1次本机上游请求；无真实Provider、真实key或实验owner。运行数据仅用于目录兼容，不代表Provider支持任何容量或图片能力。

| 目录/配置 | model/list模态 | tokenUsage运行窗口 |
|---|---|---:|
| context两字段省略，模态省略 | text,image | null |
| context两字段省略，显式text | text | null |
| context两字段null，模态省略 | text,image | null |
| context两字段null，显式text | text | null |
| context/max=32768，模态省略 | text,image | 31129 |
| context/max=32768，显式text | text | 31129 |
| context=null，max=32768，text | text | 31129 |
| context两字段省略，text，显式运行配置16384 | text | 15564 |
| 选中slug不在目录中 | 无该条目 | 258400 |

最后一例的258400与参考源码fallback 272000乘95%一致；它不是Provider容量。目录缺模态字段的image暴露已由二进制model/list直接观察。本探针没有发送图片，不能据此声称图片输入有效；unlisted模型的模态也不能由缺失列表条目推定。

## 最小实施选择

1. unknown容量可保null或省略，不必为0.166兼容发明数值。生成目录必须明确包含选中的实际slug，缺项应拒绝/重建，避免隐式fallback。
2. unknown图片能力在运行目录显式text；事实状态仍是unknown，不能写成Provider“不支持”。
3. Provider声明容量、运行配置上限和实测能力分开。明确运行配置16384确实改变内核运行窗口，但不证明供应商容量为16384；本步可先不新增这个可选配置入口。
4. 模型列表读取成功、catalog允许、fake短答通过，都不等于真实Provider工具/图片/长上下文支持。真实能力仍需D7批准后的对应探针。

## 输出与持久化边界

只导出probe.ts、pin.json、results.json、run.log、persistence-audit.json和本报告。配置剥离模板系统正文，base_instructions为空；RPC/wire/stdout诊断没有原样落盘，stderr丢弃。每例sessions/auth文件数均为0。

运行时仍建立SQLite元数据数据库，不等于产生会话正文文件。只读聚合：可读取的threads/queued_items/stage1_outputs/logs表均0行；所有9例logs表均0行。omitted-omitted的memories数据库只读打开失败，标为未确认而非0，不导出DB、WAL或其内容。完整白名单见export.json。

参考源码HEAD=3026a8e54e0f48c4d8074cd700f35b0697abc329，与codex.lock参考一致；运行的是另行pin的npm原生二进制0.166.0，不宣称该二进制由本地源码构建。
