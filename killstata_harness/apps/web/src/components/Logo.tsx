import { logoPath, LOGO_SIZE } from "../logo-art"

const PATH = logoPath()
/** Kausal 几何标志：直接画在页面里，颜色跟着文字（currentColor），深色浅色都合适。装饰性，不替代文字名称。 */
export function Logo({ size = 24, className = "" }: { size?: number; className?: string }) {
  return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox={`0 0 ${LOGO_SIZE} ${LOGO_SIZE}`} fill="currentColor" className={className}><path d={PATH} /></svg>
}
