// 状态画廊（开发工具）：网址带 ?ks-gallery=1 才出现，界面里没有入口。
// 把每个部件在每种状态下的样子同时铺开，浅色/深色跟随系统；e2e/gallery.e2e.ts 对它做对比度审计、窄屏检查和视觉回归。
// 数据是合成的，但形态取自真实录像（e2e/fixtures/sessions）：命令带工作区绝对路径、思考是英文、结果是 save_result 摘要。
import type { DataProfileColumn, DataProfileResponse, Interaction, SavedResult } from "../../../packages/contract/src"
import { InteractionCard } from "./components/Interaction"
import { ResultCard } from "./components/Results"
import { DecisionLine, ItemView, NoticeBar, StepGroup, StoppedMark, ThinkingLine, UndeliveredNote } from "./components/Items"
import type { Item } from "./store"
import { DataProfileView } from "./components/DataProfile"

const WS = "/Users/user/.killstata-harness/workspaces/9fc2443f-cbd8-4411-b4ae-1cc41b7c882e"
let n = 0
const id = () => `g${++n}`
const user = (text: string, extra: object = {}): Item => ({ id: id(), type: "userMessage", turnId: "t1", content: [{ type: "text", text }], ...extra })
const say = (text: string): Item => ({ id: id(), type: "agentMessage", turnId: "t1", text })
const think = (text: string): Item => ({ id: id(), type: "reasoning", turnId: "t1", content: [text], summary: [] })
const run = (command: string, o: Partial<Item> = {}): Item => ({ id: id(), type: "commandExecution", turnId: "t1", command: `/bin/zsh -lc '${command}'`, cwd: `${WS}/outputs`, status: "completed", exitCode: 0, durationMs: 1300, aggregatedOutput: "", ...o })

const EN = "The user wants a brief analysis plan, no execution. But I need to look at the data first (read-only allowed). Both input and output dirs are empty. So no data provided yet. I should tell the user and ask for data / key questions. Do not fabricate results."
const LONG = Array.from({ length: 60 }, (_, i) => `row ${String(i + 1).padStart(3, "0")}  ${(Math.sin(i) * 100).toFixed(4)}  ${(Math.cos(i) * 100).toFixed(4)}`).join("\n")
const MD = "## 结果概览\n\n基准回归里处理变量的系数为 **0.123**，标准误按城市聚类。\n\n| 变量 | 系数 | 标准误 |\n|---|---:|---:|\n| treat | 0.123 | 0.050 |\n| size | 0.020 | 0.010 |\n\n- 样本 9545，城市 280 个\n- 固定效应：城市、年份\n\n```python\nm = pf.feols('y ~ treat + size | city + year', data=df, vcov={'CRV1': 'city'})\n```\n\n行内 `save_result(m)` 与一段较长的说明文字，用来检查换行、行距和代码块在窄屏下的表现，不应出现横向滚动条。"

const result = (o: Partial<SavedResult["summary"]> = {}, extra: Partial<SavedResult> = {}): SavedResult => ({ id: id(), threadId: "g", turnId: "t1", path: "res/m1.json", modifiedAt: 0, ...extra,
  summary: { label: "基准", library: "pyfixest", modelClass: "Feols", dependent: "y", vcovType: "CRV1", nobs: 9545, clusters: { variables: ["city"], counts: { city: 280 } }, fixedEffects: ["city", "year"], termCount: 2,
    terms: [{ name: "treat", estimate: 0.123, stdError: 0.05, p: 0.01 }, { name: "size", estimate: 0.02, stdError: 0.01, p: 0.04 }], ...o } as SavedResult["summary"] })
const manyTerms = Array.from({ length: 12 }, (_, i) => ({ name: `control_${i + 1}`, estimate: (i - 6) / 10, stdError: 0.05, p: i % 4 === 0 ? null : 0.1 + i / 40 }))

// 仅供状态画廊的合成数据；纯视图不请求画像接口或模型。
function profileExample(sample = false): Extract<DataProfileResponse, { status: "ready" }> {
  const n = sample ? 10 : 48, empty = { total: 0, included: 0, omitted: 0, truncated: 0 }
  const diagnostics = { scope: "full_read" as const, naMarkers: 0, textNumbers: 0, trimmedWhitespace: 0, numericCellsAsText: 0, unparsed: null, labels: null }
  const code: DataProfileColumn = { index: 0, name: "观测代码（用于检查窄屏长列名和键盘展开，仅合成展示）", pandasDtype: "string", logicalType: "text", observed: n, missing: 0, nonFinite: 0, uniqueNonMissing: n, constant: false, leadingZeroRetainedCount: 0, readDiagnostics: diagnostics, numeric: null,
    topValues: Array.from({ length: 5 }, (_, i) => ({ type: "text", value: "R" + String((sample ? Math.floor(i * 47 / 9) : i) + 1).padStart(3, "0"), truncated: false, count: 1 })) }
  const amount: DataProfileColumn = { ...code, index: 1, name: "合成数值", pandasDtype: "Float64", logicalType: "numeric", uniqueNonMissing: 1, constant: true,
    numeric: { n, min: .125, q25: .125, median: .125, q75: .125, max: .125, mean: .125, std: 0 }, topValues: [{ type: "number", value: .125, truncated: false, count: n }] }
  const profile = { schema: "killstata_data_profile" as const, version: 1 as const, inputSHA256: "a".repeat(64), readSpecHash: "b".repeat(64), effectiveReadSpec: { format: "csv", headerRows: 1, footerRows: 0, naMarkers: ["", "NA"] }, calculator: { version: "1.0.1", engineVersion: "画廊示例", pythonVersion: "画廊示例", libraries: {}, policy: {} },
    evidence: { computation: "owned_reader_call" as const, sourceAuthentication: "unverified" as const }, table: { rows: 48, columns: 2, droppedEmptyRows: 0 },
    scope: { kind: sample ? "sample" as const : "full" as const, populationRows: 48, observedRows: n, strategy: sample ? "evenly_spaced_v1" as const : "all" as const, positionsSha256: "d".repeat(64) }, columns: [code, amount],
    keyCandidates: [{ columns: [code.name], origin: "name_candidate" as const, nullKeyRows: 0, duplicateRows: 0, duplicateExcessRows: 0, distinctNonNullKeys: n, observedUnique: true, fullTableUnique: sample ? null : true, examples: [] }], timeCoverage: [], suspicions: [],
    readDiagnostics: { scope: "full_read" as const, confirmedByUser: false, fullReadRows: 48, warnings: [], warningSummary: empty, warningOmissionReason: null } }
  return { schema: "killstata_data_profile_response", version: 1, status: "ready", jobId: "gallery-profile", binding: { workspaceId: "gallery", inputName: "合成面板.csv", inputSHA256: profile.inputSHA256, confirmationSHA256: null, calculatorFingerprint: "c".repeat(64), readSpecHash: profile.readSpecHash }, profile }
}

const q = (over: Partial<Interaction> = {}): Interaction => ({ id: id(), threadId: "g", turnId: "t1", kind: "question", questions: [{ id: "q1", header: "处理分配", question: "两种学习方法是随机分配的，还是学生/班级自选的？", isOther: true,
  options: [{ label: "随机分配（推荐）", description: "可直接比较组间差异，因果解释最强。" }, { label: "自行选择", description: "存在自选择，需要倾向得分匹配或工具变量。" }, { label: "按班级整群分配", description: "处理发生在班级层面，需整群随机设计。" }] }], ...over } as Interaction)

function Block({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2 border-t border-line pt-4">
      <h2 className="text-[13px] font-semibold">{title}{note ? <span className="ml-2 font-normal text-mute">{note}</span> : null}</h2>
      <div className="space-y-3">{children}</div>
    </section>
  )
}

export default function Gallery() {
  return (
    <main aria-label="状态画廊" className="mx-auto w-full max-w-3xl space-y-6 bg-bg px-4 py-6 text-ink">
      <h1 className="text-lg font-semibold">状态画廊 <span className="text-[13px] font-normal text-mute">开发工具：每个部件的每种状态</span></h1>

      <Block title="用户与回答">
        <ItemView item={user("检查这份数据的面板结构和缺失情况")} />
        <ItemView item={user("补充：主角改成一只狗。", { steer: true })} />
        <ItemView item={say(MD)} />
        <ItemView item={say("正在写回答，这一句还没有写完")} live />
        <ItemView item={{ id: id(), type: "contextCompaction", turnId: "t1" }} />
        <ThinkingLine />
      </Block>

      <Block title="过程步骤" note="进行中 / 已完成 / 失败 / 长输出 / 英文思考">
        <StepGroup live items={[run("ls -la"), think("**Looking at the data**\nFirst I check the panel structure.\n\n**Planning the regression**\nThen estimate two-way fixed effects and cluster by cit")]} />
        <StepGroup live={false} items={[think("**Check the inputs first**\nThe inputs folder is empty, so there is no data to analyse yet."), run("ls -la"), run("cat notes.txt"), run("python describe.py"), run("python fit.py"), run("mkdir out"), run("echo done")]} />
        <StepGroup live items={[run("ls -la", { aggregatedOutput: "total 0\ndrwx------  2 user  staff  64 .\n" }), think(EN), run(`python ${WS}/outputs/run.py`, { status: "inProgress", durationMs: undefined })]} />
        <StepGroup live={false} items={[think(EN), run(`ls -la ${WS}/inputs ${WS}/outputs`, { aggregatedOutput: "total 0\ndrwx------  2 user  staff  64 .\ndrwx------ 10 user  staff 320 ..\n" }), run(`cat "/private${WS}/codex-home/skills/research-workflow/SKILL.md"`, { aggregatedOutput: "---\nname: research-workflow\n---\n# 研究流程\n" })]} />
        <StepGroup live={false} items={[run("echo hello-ux", { aggregatedOutput: "hello-ux\n" }), run("cat 不存在的文件.txt", { status: "failed", exitCode: 1, aggregatedOutput: "cat: 不存在的文件.txt: No such file or directory\n" })]} />
        <StepGroup live={false} items={[run("python describe.py", { durationMs: 8200, aggregatedOutput: LONG })]} />
        <StepGroup live={false} items={[run(`python -c "import pyfixest"`, { status: "failed", exitCode: 1, aggregatedOutput: `Traceback (most recent call last):\n  File "${WS}/outputs/run.py", line 3, in <module>\n    import pyfixest\n  File "/Users/user/.killstata-harness/runtime/venv/lib/python3.12/site-packages/pyfixest/__init__.py", line 1\nImportError: boom\n` })]} />
      </Block>

      <Block title="提问与审批" note="模型提问 / 命令审批 / 联网审批 / 文件修改审批">
        <InteractionCard i={q()} />
        <InteractionCard i={q({ questions: [{ id: "a", header: "确认", question: "要按省份聚类吗？", isOther: false, options: [{ label: "是", description: "" }, { label: "否", description: "" }] }, { id: "b", header: "样本", question: "是否剔除缺失值超过 30% 的城市？", isOther: true, options: [] }] } as any)} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "command", command: "python run.py", cwd: `${WS}/outputs`, reason: "需要在沙箱外读取数据库", network: false }} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "command", command: "pip download pyfixest", reason: "安装依赖需要联网", network: true }} />
        <InteractionCard i={{ id: id(), threadId: "g", turnId: "t1", kind: "fileChange", reason: "需要修改 run.py" }} />
        <DecisionLine question="两种学习方法是随机分配的吗？" answer="随机分配（推荐）" />
      </Block>

      <Block title="方案" note="最新（可执行）/ 已过期（只读）">
        <ItemView latest item={{ id: id(), type: "plan", turnId: "t1", text: "## 分析方案\n\n1. 检查数据结构与缺失\n2. 主规格：OLS，处理变量为是否使用新方法\n3. 稳健性：更换聚类层级" }} />
        <ItemView item={{ id: id(), type: "plan", turnId: "t0", text: "## 旧方案\n\n已经被后面的回合取代。" }} />
      </Block>

      <Block title="模型结果卡" note="系数很多 / 空值">
        <ResultCard r={result()} />
        <ResultCard r={result({ termCount: 12, terms: manyTerms as any, label: "加控制变量" }, { path: "res/m2.json" })} />
        <ResultCard r={result({ vcovType: null, nobs: null, clusters: { variables: [], counts: {} }, fixedEffects: [], dependent: null, label: "", terms: [{ name: "x", estimate: 1e-7, stdError: null, p: null }], termCount: 1 } as any, { path: "res/raw_output.json" })} />
      </Block>

      <Block title="提示与标记" note="警告 / 重试中 / 失败 / 未交付 / 已停止">
        <NoticeBar level="warning" message="模型服务暂时没有响应，正在自动重试（1/5）" onClose={() => {}} />
        <NoticeBar level="error" message="模型服务出错，自动重试后仍然失败。可以稍后点“重试”，或在模型设置里测试连接。" action={{ label: "重试", run: () => {} }} onClose={() => {}} />
        <NoticeBar level="error" message="模型密钥无效或已过期（401），请在模型设置里更新。" onClose={() => {}} />
        <UndeliveredNote />
        <StoppedMark />
      </Block>

      <Block title="数据画像" note="全量 / 抽样 / 生成中 / 待确认 / 失败">
        <DataProfileView state={{ kind: "ready", response: profileExample() }} />
        <DataProfileView state={{ kind: "ready", response: profileExample(true) }} />
        <DataProfileView state={{ kind: "pending" }} />
        <DataProfileView state={{ kind: "needs_confirmation" }} onConfirm={() => {}} />
        <DataProfileView state={{ kind: "failed", message: "数据或读取方式已经变化，请重新生成画像。" }} onRetry={() => {}} />
        <DataProfileView state={{ kind: "unsupported" }} />
      </Block>
    </main>
  )
}
