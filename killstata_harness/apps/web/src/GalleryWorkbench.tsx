// 状态画廊 M3 IDE 多标签、大表虚拟网格与代码高亮/版本对比静态预览（零网络请求）。
import { CodeAndDiffView } from "./components/CodeAndDiffView"
import { VirtualDataGrid } from "./components/VirtualDataGrid"
import { WorkbenchTabBar } from "./components/WorkbenchTabBar"

const SAMPLE_GRID_COLUMNS = ["region", "year", "did", "hq_index", "gdp_pc", "pop_log", "fin_dev"] as const
const SAMPLE_GRID_ROWS: readonly (readonly unknown[])[] = Array.from({ length: 120 }, (_, i) => {
  const region = ["北京", "上海", "江苏", "浙江", "广东", "四川"][i % 6]!
  const year = 2012 + Math.floor(i / 6) % 10
  const did = year >= 2016 && i % 2 === 0 ? 1 : 0
  return [
    region,
    year,
    did,
    Number((0.42 + (i % 9) * 0.031 + did * 0.058).toFixed(4)),
    Number((58200 + i * 310).toFixed(1)),
    Number((6.15 + (i % 7) * 0.14).toFixed(3)),
    i % 17 === 0 ? null : Number((1.12 + (i % 5) * 0.08).toFixed(3)),
  ]
})

const SAMPLE_PY_BEFORE = `import statspai as sp
import pandas as pd

df = pd.read_excel("../inputs/did.xlsx")
# 基准双向固定效应估计
res = sp.did(
    df, y="hq_index", treat="did",
    fe=["region", "year"], cluster="region",
)
print(res.summary())
`

const SAMPLE_PY_AFTER = `import statspai as sp
import pandas as pd

df = pd.read_excel("../inputs/did.xlsx")
# 稳健性：加入控制变量与交错 DID 动态事件研究
controls = ["gdp_pc", "pop_log", "fin_dev"]
res = sp.did(
    df, y="hq_index", treat="did", controls=controls,
    fe=["region", "year"], cluster="region",
)
ev = sp.event_study(df, y="hq_index", treat="did", time="year", id="region")
print(res.summary())
`

export function WorkbenchTabBarGalleryPreview() {
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-sunk">
      <WorkbenchTabBar staticPreview />
    </div>
  )
}

export function VirtualDataGridGalleryPreview() {
  return (
    <div className="h-[260px] overflow-hidden rounded-xl border border-line bg-paper">
      <VirtualDataGrid
        columns={SAMPLE_GRID_COLUMNS}
        rows={SAMPLE_GRID_ROWS}
        totalRows={12000}
        rowOffset={0}
        ariaLabel="虚拟数据网格预览"
      />
    </div>
  )
}

export function CodeAndDiffViewGalleryPreview() {
  return (
    <div className="flex h-[280px] flex-col overflow-hidden rounded-xl border border-line bg-paper">
      <CodeAndDiffView
        title="analysis.py"
        text={SAMPLE_PY_AFTER}
        initialCompare={{ label: "baseline.py", text: SAMPLE_PY_BEFORE }}
        defaultDiffMode
      />
    </div>
  )
}
