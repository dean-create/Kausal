import { lazy, Suspense } from "react"
import { createRoot } from "react-dom/client"
import Welcome, { WELCOME_KEY } from "./Welcome"
import "katex/dist/katex.min.css"
import "./index.css"
// 状态画廊（开发工具）：网址带 ?ks-gallery=1 才加载，界面里没有入口；单独分包，不进主包。
const Gallery = lazy(() => import("./Gallery"))
const Demo = lazy(() => import("./Demo"))
const App = lazy(() => import("./App").then((m) => ({ default: m.App })))
const query = new URLSearchParams(window.location.search)
let started = query.has("ks-start")
try { started ||= localStorage.getItem(WELCOME_KEY) === "1" } catch { /* 无痕模式下仍保留显式入口。 */ }
const screen = query.has("ks-gallery") ? <Gallery /> : (query.has("ks-demo") || query.has("demo")) ? <Demo /> : started && !query.has("ks-welcome") ? <App /> : <Welcome />
createRoot(document.getElementById("root")!).render(<Suspense fallback={<p className="p-5 text-sm text-mute">正在打开…</p>}>{screen}</Suspense>)
