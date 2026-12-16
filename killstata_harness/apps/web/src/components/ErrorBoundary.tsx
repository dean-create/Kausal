import { RotateCcw, TriangleAlert } from "lucide-react"
import {
  Component,
  createContext,
  Fragment,
  lazy,
  Suspense,
  useContext,
  type ComponentProps,
  type ComponentType,
  type ErrorInfo,
  type LazyExoticComponent,
  type ReactNode,
} from "react"

let nextRetryEpoch = 0
const RetryGenerationContext = createContext(0)

/** 可重试懒加载封装：当分包 import 首次失败后，ErrorBoundary 点击「重试」或重新挂载递增重试代际时重建 React.lazy，避免命中 React 19 永久缓存的 Rejected 单例。 */
export function retryableLazy<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
): ComponentType<ComponentProps<T>> {
  let failedAtGen: number | null = null
  let Inner: LazyExoticComponent<T> | null = null
  const createInner = (gen: number): LazyExoticComponent<T> =>
    lazy(() => {
      try {
        return loader().catch((err) => {
          failedAtGen = gen
          throw err
        })
      } catch (err) {
        failedAtGen = gen
        return Promise.reject(err)
      }
    })
  function RetryableLazy(props: ComponentProps<T>) {
    const gen = useContext(RetryGenerationContext)
    if (!Inner || (failedAtGen !== null && gen !== failedAtGen)) {
      failedAtGen = null
      Inner = createInner(gen)
    }
    return <Inner {...props} />
  }
  RetryableLazy.displayName = "RetryableLazy"
  return RetryableLazy
}

export type ErrorBoundaryProps = {
  children?: ReactNode
  label?: string
  compact?: boolean
  onRetry?: () => void
  /** 仅用于画廊静态预览或单测展示错误兜底态。 */
  initialError?: Error | null
}

type ErrorBoundaryState = {
  error: Error | null
  retryKey: number
}

/** 极简错误边界：拦住懒加载分包失效或子模块运行异常，防止全屏白屏并提供重试与刷新恢复。 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { error: props.initialError ?? null, retryKey: ++nextRetryEpoch }
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 已由状态兜底呈现；不在前端打印可能含路径的堆栈
  }

  private handleRetry = () => {
    this.props.onRetry?.()
    this.setState({ error: null, retryKey: ++nextRetryEpoch })
  }

  private handleReload = () => {
    if (typeof window !== "undefined") window.location.reload()
  }

  override render() {
    const { error, retryKey } = this.state
    const { label, compact, children } = this.props
    if (!error) {
      return (
        <RetryGenerationContext.Provider value={retryKey}>
          <Fragment key={retryKey}>{children}</Fragment>
        </RetryGenerationContext.Provider>
      )
    }
    const title = label ? `${label}加载失败` : "模块加载失败"
    if (compact) {
      return (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-card px-3 py-2.5 text-xs text-ink shadow-card">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
            <TriangleAlert size={13} aria-hidden className="shrink-0 text-warn" />
            <span className="truncate">{title}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button type="button" onClick={this.handleRetry} className="inline-flex items-center gap-1 rounded-md border border-line bg-sunk px-2 py-0.5 font-medium text-ink hover:bg-hover">
              <RotateCcw size={11} aria-hidden />
              <span>重试</span>
            </button>
            <button type="button" onClick={this.handleReload} className="rounded-md bg-accent px-2 py-0.5 font-medium text-accent-ink hover:opacity-90">
              刷新页面
            </button>
          </span>
        </div>
      )
    }
    return (
      <div className="grid min-h-[220px] h-full w-full place-items-center bg-bg p-6">
        <div role="alert" className="flex w-full max-w-sm flex-col items-center rounded-2xl border border-line bg-card p-6 text-center shadow-card">
          <TriangleAlert size={20} aria-hidden className="text-warn" />
          <p className="mt-2.5 text-sm font-medium text-ink">{title}</p>
          <p className="mt-1 text-xs leading-relaxed text-soft">页面资源可能已更新或暂时不可用，请重试或刷新。</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button type="button" onClick={this.handleRetry} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card px-3.5 py-1.5 text-xs font-medium text-ink hover:bg-hover">
              <RotateCcw size={12} aria-hidden />
              <span>重试</span>
            </button>
            <button type="button" onClick={this.handleReload} className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90">
              刷新页面
            </button>
          </div>
        </div>
      </div>
    )
  }
}

/** 组合 ErrorBoundary 与 Suspense，统一保护 React.lazy 分包加载。 */
export function LazyBoundary({
  fallback,
  label,
  compact,
  onRetry,
  children,
}: {
  fallback: ReactNode
  label?: string
  compact?: boolean
  onRetry?: () => void
  children: ReactNode
}) {
  return (
    <ErrorBoundary label={label} compact={compact} onRetry={onRetry}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </ErrorBoundary>
  )
}
