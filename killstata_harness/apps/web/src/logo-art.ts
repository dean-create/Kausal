// Kausal 品牌徽标（24×24 几何字母 K + 因果折线切面）：界面里用 currentColor 画，深浅色都合适；图标文件用 scripts/make-logo.ts 生成。
export const LOGO_SIZE = 24
export const LOGO_PATH = "M4.2 3h3.2v18H4.2V3Zm11.3 0h4.3L13 12l6.8 9h-4.3L8.7 12l6.8-9Z"
export function logoPath(): string {
  return LOGO_PATH
}
