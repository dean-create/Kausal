import { createRoot } from "react-dom/client"
import { LazyBoundary, retryableLazy } from "./components/ErrorBoundary"
import { isLocalRuntime } from "./demo-showcase-data"
import { isTauriDesktop } from "./lib/desktop-bridge"
import Welcome, { resolveInitialScreen, WELCOME_KEY } from "./Welcome"
import "./index.css"
// 状态画廊（开发工具）：网址带 ?ks-gallery=1 才加载，界面里没有入口；单独分包，不进主包。
const Gallery = retryableLazy(() => import("./Gallery"))
const Demo = retryableLazy(() => import("./Demo"))
const CanvasDetachedWindow = retryableLazy(() => import("./components/CanvasDetachedWindow").then((m) => ({ default: m.CanvasDetachedWindow })))
const QuickEntry = retryableLazy(() => import("./components/QuickEntry").then((m) => ({ default: m.QuickEntry })))
const App = retryableLazy(() => import("./App").then((m) => ({ default: m.App })))
let welcomed = false
try { welcomed = localStorage.getItem(WELCOME_KEY) === "1" } catch { /* 无痕模式下仍按运行环境决定入口。 */ }
const kind = resolveInitialScreen(window.location.search, {
  localRuntime: isLocalRuntime(),
  desktop: isTauriDesktop(),
  welcomed,
})
const screen = kind === "gallery"
  ? <Gallery />
  : kind === "canvas"
    ? <CanvasDetachedWindow />
    : kind === "quick-entry"
      ? <QuickEntry />
      : kind === "demo"
        ? <Demo />
        : kind === "app"
          ? <App />
          : <Welcome />
createRoot(document.getElementById("root")!).render(<LazyBoundary label="页面" fallback={<p className="p-5 text-sm text-mute">正在打开…</p>}>{screen}</LazyBoundary>)
