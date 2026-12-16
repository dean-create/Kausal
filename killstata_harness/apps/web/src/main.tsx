import { createRoot } from "react-dom/client"
import { LazyBoundary, retryableLazy } from "./components/ErrorBoundary"
import Welcome, { WELCOME_KEY } from "./Welcome"
import "./index.css"
// 状态画廊（开发工具）：网址带 ?ks-gallery=1 才加载，界面里没有入口；单独分包，不进主包。
const Gallery = retryableLazy(() => import("./Gallery"))
const Demo = retryableLazy(() => import("./Demo"))
const App = retryableLazy(() => import("./App").then((m) => ({ default: m.App })))
const query = new URLSearchParams(window.location.search)
let started = query.has("ks-start")
try { started ||= localStorage.getItem(WELCOME_KEY) === "1" } catch { /* 无痕模式下仍保留显式入口。 */ }
const screen = query.has("ks-gallery") ? <Gallery /> : (query.has("ks-demo") || query.has("demo")) ? <Demo /> : started && !query.has("ks-welcome") ? <App /> : <Welcome />
createRoot(document.getElementById("root")!).render(<LazyBoundary label="页面" fallback={<p className="p-5 text-sm text-mute">正在打开…</p>}>{screen}</LazyBoundary>)
