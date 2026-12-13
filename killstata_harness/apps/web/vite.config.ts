import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

/** 仅保留 KaTeX .woff2 字体，剔除冗余 .woff/.ttf 回退（省 ~817 KB）。 */
function stripLegacyKatexFonts(): Plugin {
  return {
    name: "strip-legacy-katex-fonts",
    enforce: "post",
    generateBundle(_options, bundle) {
      const removed: string[] = []
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type === "asset" && /katex/i.test(fileName) && /\.(?:ttf|woff)$/i.test(fileName)) {
          delete bundle[fileName]
          removed.push(fileName)
        }
      }
      if (!removed.length) return
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "asset" && chunk.fileName.endsWith(".css") && typeof chunk.source === "string") {
          chunk.source = chunk.source
            .replace(/,\s*url\([^)]*KaTeX[^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/gi, "")
            .replace(/url\([^)]*KaTeX[^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)\s*,?/gi, "")
        }
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), stripLegacyKatexFonts()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replaceAll("\\", "/")
          if (normalized.includes("vite/preload-helper") || normalized.includes("commonjsHelpers")) {
            return "react-vendor"
          }
          if (normalized.includes("/node_modules/")) {
            if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) return "react-vendor"
            if (/\/node_modules\/(?:katex|react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile)/.test(normalized)) {
              return "markdown-katex"
            }
            if (/\/node_modules\/lucide-react\//.test(normalized)) return "icons-vendor"
            return undefined
          }
          if (/\/packages\/contract\/src\//.test(normalized)) return "app-core"
          if (/\/apps\/web\/src\/(?:store|api|prefs|usage|hygiene|focus|display|demo-format)\.ts$/.test(normalized)) {
            return "app-core"
          }
          if (/\/apps\/web\/src\/components\/ProviderLogos\.tsx$/.test(normalized)) return "provider-logos"
          if (/\/apps\/web\/src\/components\/(?:ProvidersSettings|ModelsSettings)\.tsx$/.test(normalized)) {
            return "settings-models"
          }
          if (/\/apps\/web\/src\/components\/FreeTrialGuide\.tsx$/.test(normalized)) return "free-trial"
          if (/\/apps\/web\/src\/components\/ModelChip\.tsx$/.test(normalized)) return "model-picker"
          if (/\/apps\/web\/src\/(?:components\/Items\.tsx|math\.ts)$/.test(normalized)) return "message-items"
          if (/\/apps\/web\/src\/components\/(?:Results|SpecCurvePanel|DataEditorAuditCard|ArFResultView)\.tsx$/.test(normalized)) {
            return "results-view"
          }
          return undefined
        },
      },
    },
  },
})
