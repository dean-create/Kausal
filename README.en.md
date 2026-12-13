<div align="center">

<img src="assets/readme/kausal-logo.png" alt="Kausal Logo" width="88" height="88" />

# Kausal

**Local-First, Auditable, Byte-Reproducible AI Workbench for Empirical Research**

[简体中文](README.md) · **English**

[![Version](https://img.shields.io/badge/version-v0.2.11-2563eb?style=flat-square)](https://github.com/dean-create/Kausal/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20.dmg-111827?style=flat-square&logo=apple)](https://github.com/dean-create/Kausal/releases/latest)
[![Windows](https://img.shields.io/badge/Windows-x64%20Offline%20.zip-0078d4?style=flat-square&logo=windows)](https://github.com/dean-create/Kausal/releases/latest)
[![Online Demo](https://img.shields.io/badge/Online%20Demo-Try%20Without%20Install-7c3aed?style=flat-square)](https://dean-create.github.io/Kausal/?demo=1)

[Try Online Demo](https://dean-create.github.io/Kausal/?demo=1) · [Download (macOS / Windows)](https://github.com/dean-create/Kausal/releases/latest) · [Quick Start](#quick-start) · [Run from Source](#run-from-source)

</div>

---

> **Kausal delivers more than a one-off script — it delivers auditable, independently reproducible empirical results ready for publication.**
> Bring your own model API key and local machine. Your datasets and computation stay 100% local: multi-table joins & data profiling → specification confirmation → econometric estimation & diagnostics → publication-ready three-line tables & coefficient plots → standalone reproduction bundle (`package.zip`).

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/workbench-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/workbench-light.png" />
    <img src="assets/readme/workbench-light.png" alt="Kausal Empirical Research Workbench" width="100%" />
  </picture>
</div>

## Interactive Demo

<div align="center">
  <img src="assets/readme/kausal-demo.gif" alt="Kausal Workflow Demo" width="100%" />
  <br />
  <sub>
    HD video: <a href="assets/readme/kausal-demo.mp4">kausal-demo.mp4</a> ·
    Or try the <a href="https://dean-create.github.io/Kausal/?demo=1">Interactive Online Demo (no API key required)</a>
  </sub>
</div>

## Key Features

| Capability | Details |
| --- | --- |
| **Local-First & Read-Only Raw Data** | Datasets and computations stay on your computer. Original inputs are strictly read-only. Connect directly to 26 built-in model providers (DeepSeek, Agnes AI, OpenAI, Anthropic, Gemini, OpenRouter, Ollama, etc.) or any custom compatible endpoint with BYOK. |
| **Real Econometrics Engine** | Ships with an isolated Python 3.12 scientific stack (`pyfixest`, `linearmodels`, `statsmodels`, `statspai`, `duckdb`, etc.) covering Panel FE, modern staggered DID, IV/2SLS, RDD, PSM, Synthetic Control, Spatial Econometrics, and 1,000+ empirical estimators. |
| **Auditable Byte-for-Byte Reproduction** | Clean-directory offline replay verification, sample lineage tracking (`sample_flow.json`), L1/L2/L3 credibility grading, portable reproduction bundles (`package.zip`), and companion static Stata `.do` scripts. |
| **Publication-Ready Tables & Figures** | Export Word (`.docx`), LaTeX (`.tex`), Markdown, and Excel three-line tables plus high-DPI coefficient plots, with built-in journal presets (AER, QJE, JPE, *Economic Research Journal*, *Management World*) and an Evidence Matrix composer. |

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="assets/readme/workbench-light.png" alt="Light Workbench & Data Profile" />
      <p align="center"><sub>Light Workbench · Sample Data & Automatic Data Profile</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/workbench-dark.png" alt="Dark Workbench" />
      <p align="center"><sub>Dark Workbench · Focused Empirical Research</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-demo-result.png" alt="Two-Way FE Delivery & Reproduction Check" />
      <p align="center"><sub>Structured Delivery · Three-Line Table & Clean Replay Verification</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-journal-settings.png" alt="Journal Formatting & Live KaTeX Preview" />
      <p align="center"><sub>Journal Formatting · Top-Journal Presets & Live KaTeX Preview</sub></p>
    </td>
  </tr>
</table>

## Quick Start

### Option 1: Try Online (No Install, No API Key)

Open [https://dean-create.github.io/Kausal/?demo=1](https://dean-create.github.io/Kausal/?demo=1) to replay a complete two-table merge, two-way fixed effects estimation, publication table, and clean reproduction check on synthetic data directly in your browser.

### Option 2: Download Desktop Package (Recommended)

Visit [GitHub Releases](https://github.com/dean-create/Kausal/releases/latest):

- **macOS (Apple Silicon `arm64`)**: Download `Kausal-macOS-arm64.dmg` → drag **Kausal** to Applications → double-click to launch (runs quietly in the menu bar, bootstraps an isolated Python 3.12 runtime on first launch, and opens the local workbench).
- **Windows (x64 Setup Wizard, Recommended)**: Download `Kausal-Setup-x64.exe` (bundles standalone Python 3.12 and offline scientific wheels — no pre-installed Python or Node required) → run the wizard to choose any install drive/folder (C:, D:, etc.) with Desktop/Start Menu shortcuts and standard uninstall; portable `Kausal-win-x64.zip` is also provided.

> See [killstata_harness/docs/install.md](killstata_harness/docs/install.md) for detailed installation and checksum instructions.

### Option 3: Run from Source

Requires [Bun](https://bun.sh/) (≥ 1.3) and Python 3.12:

```bash
git clone https://github.com/dean-create/Kausal.git
cd Kausal/killstata_harness
bun run setup          # Prepare pinned Codex, isolated Python 3.12 engine, and Web build
bun run doctor         # Verify local environment
bun run start          # Start local workbench; add your API key in Settings → Models
```

## Architecture

```text
Browser (React + KaTeX + 4-Tab Research Canvas)
   │  HTTP / SSE (127.0.0.1 loopback + one-time launch token session cookie)
   ▼
Gateway (apps/gateway) ──▶ codex app-server (JSON-RPC) ──▶ Model Adapter ──▶ 26 Providers / Ollama
   │
   └─▶ Python 3.12 Econometrics Engine (read-only raw inputs · clean replay · 9-format export)
```

Thread/turn orchestration is powered by [Codex](https://github.com/openai/codex) (pinned in `killstata_harness/codex.lock`; third-party notices in `killstata_harness/licenses/`).

## Supported Data Formats & Providers

- **Data & Reference Formats**: `.csv` (automatic encoding detection), `.xlsx` / `.xls`, `.dta` (with Stata variable & value labels), `.sav` / `.zsav`, `.parquet` (DuckDB read-only SQL), plus `.pdf` / `.docx` reference anchors.
- **Model Providers (BYOK)**: 26 built-in providers including DeepSeek, Agnes AI, OpenAI, Anthropic, Google Gemini, OpenRouter, Ollama, and custom OpenAI/Anthropic-compatible endpoints.

## Disclaimer & License

- **Reproducibility ≠ Identification**: Passing clean byte-for-byte replay and L1/L2/L3 verification confirms computational integrity and traceability, not causal identification validity.
- **License**: Released under the [MIT License](LICENSE).
