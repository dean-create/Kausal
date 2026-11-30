# S04b2 同卡execution参数层已接，尚非执行就绪

Root共享ExecutionPlan/Scalar/Step/Predicate及MainSpec.execution可选类型已落；角色/主规格变量不复制，新三目标patch66355e7a…1b55精确接（ledger4d512ccf…b3da，modulee4374731…8a0d，test9c44d2ff…d155）。只有限计划parse/展开默认/完整同卡显示/参数同义确认复用。Root当前不接worker弹卡前skip，因为server输入/读法/预演锚点尚未绑定，confirmed参数不能当execution-ready。

执行计划支持多input逻辑别名，有序merge双侧key、filter、winsor/unit，显式PF引擎/vcov/权重/SSC/单例/共线参数；不从自由sample/inference猜实际行为。typed integer/date保精确、不歧义日期；未知/不适用真拒，legacy无execution保原。

Root主树定向8/80通过，新Runtime只execution-plan来源正反1/6/0，Source pins/终态见actual-*.json。作者8/80/strict0；独审原7/73+三类反例复现P2：合法单列名x、z与两列x/z卡片相同。v2只execution角色数组JSON显示（引号和边界），同原例1/2绿、10pin0漂移；legacy原样，原红保留。初Root-p0因新文件+++b头被check拦未变主树，核头改-p1后串行接。

三类边界：坏参数/非法值拒绝；所有生效默认与步骤可见且不同真实角色数组可区分；同义保持旧归属、实质变新决定/同毫秒不覆盖旧历史。不读取数据、不执行Python、不认证来源、不授处理权限；私有prepared绑定、runner、receipt和新正式交付D3仍待，无真实Provider或wholeGate。
