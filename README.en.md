<div align="center">

<img src="assets/readme/kausal-logo.png" alt="Kausal Logo" width="88" height="88" />

# Kausal

**Local-First, Auditable, Byte-Reproducible AI Workbench for Empirical Research**

[简体中文](README.md) · **English**

[![Version](https://img.shields.io/badge/version-v0.2.19-2563eb?style=flat-square)](https://github.com/dean-create/Kausal/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20.dmg-111827?style=flat-square&logo=apple)](https://github.com/dean-create/Kausal/releases/latest)
[![Windows](https://img.shields.io/badge/Windows-x64%20Setup%20.exe%20%2F%20.zip-0078d4?style=flat-square&logo=windows)](https://github.com/dean-create/Kausal/releases/latest)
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
| **Local-First & Zero-Friction Onboarding** | Datasets and computations stay 100% on your machine with read-only raw inputs. Connect directly (BYOK) to **26 built-in providers** (DeepSeek, Agnes AI, OpenAI, Anthropic, Gemini, OpenRouter, Ollama, etc.) with one-click API key portal links and an in-app **Agnes AI free-tier quickstart**. |
| **Production Econometrics Engine** | Bundles an isolated Python 3.12 stack (`pyfixest`, `linearmodels`, `statsmodels`, `statspai`, `rdrobust`, `duckdb`, `pyarrow`) covering Panel FE, staggered DID, IV/2SLS, RDD, PSM, Synthetic Control, Spatial Econometrics, and 1,000+ estimators — plus **13–23× faster** vectorized CSV ingestion and optional built-in Stata / R MCP parity bridges. |
| **10× Research Studio** | **Zero-Token Plot Studio** (16ms live journal palettes, CI/baseline styling, 600 DPI PNG / SVG / vector PDF); **Live Manuscript** (Word/LaTeX slot binding with red/green change audit diffs); **Interactive Causal DAG** (deterministic Bayes-Ball d-separation flagging colliders & bad controls); **Blind Referee Simulator**, Stata `.do` migration, and PDF replication matrix. |
| **Auditable Byte-for-Byte Reproduction** | Clean-directory offline replay, sample lineage (`sample_flow.json`), L1/L2/L3 credibility grading (with panel/cluster block bootstrap), 6 top-journal table presets (AER, QJE, JPE, *Economic Research Journal*, *Management World*), and standalone `package.zip` bundles. |

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-demo-result.png" alt="Two-Way FE Delivery & Clean Replay Check" />
      <p align="center"><sub><b>Structured Delivery</b> · Three-Line Table & 4/4 Byte-Identical Replay Verification</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-plot-studio.png" alt="Zero-Token Plot Studio" />
      <p align="center"><sub><b>Zero-Token Plot Studio</b> · Live Journal Styling & 600 DPI PNG / SVG / PDF Export</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-causal-dag.png" alt="Interactive Causal DAG & Collider Detection" />
      <p align="center"><sub><b>Interactive Causal DAG</b> · Offline d-Separation Flagging Colliders & Bad Controls</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-live-manuscript.png" alt="Live Manuscript & Change Audit Diff" />
      <p align="center"><sub><b>Live Manuscript</b> · Word/LaTeX Slot Refresh & Red/Green Change Audit</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/readme/feature-journal-settings.png" alt="Journal Formatting & Live Three-Line Table Preview" />
      <p align="center"><sub><b>Journal Formatting</b> · Top-Journal Presets & Live Three-Line Table Preview</sub></p>
    </td>
    <td width="50%">
      <img src="assets/readme/feature-models-free.png" alt="26 Model Providers & Agnes AI Free-Tier Quickstart" />
      <p align="center"><sub><b>26 Built-In Providers</b> · Agnes AI Free-Tier Quickstart & Direct API Key Links</sub></p>
    </td>
  </tr>
</table>

## Quick Start

### Option 1: Try Online (No Install, No API Key)

Open [https://dean-create.github.io/Kausal/?demo=1](https://dean-create.github.io/Kausal/?demo=1) to replay a complete two-table merge, two-way fixed effects estimation, publication table, and clean reproduction check on synthetic data directly in your browser.

### Option 2: Download Desktop Package (Recommended)

Visit [GitHub Releases](https://github.com/dean-create/Kausal/releases/latest):

- **macOS (Apple Silicon `arm64`)**: Download the slim native desktop package `Kausal-macOS-arm64.dmg` → drag **Kausal** to Applications → double-click to open the standalone desktop app (no browser tab hopping, unified light/dark titlebar, native file pickers, and on-demand two-layer reuse/isolation of local Python 3.12+ environments).
- **Windows (x64 Native Desktop Setup Wizard, Recommended)**: Download the slim installer `Kausal-Setup-x64.exe` (no 300MB+ offline wheel bloat, zero console popups) → choose any install drive/folder (C:, D:, etc.) and launch as a standalone native desktop app; detects local Python 3.12+ / Conda / venv environments in milliseconds and provisions an isolated runtime on demand with in-app progress UI.

<details>
<summary><b>First-Launch OS Security Prompt Guide (macOS Gatekeeper / Windows SmartScreen, 10s)</b></summary>

Early open-source desktop builds do not yet carry a commercial EV code-signing certificate, so macOS or Windows may show a standard first-launch warning:

- **macOS ("Unidentified Developer" / Gatekeeper)**:
  1. **GUI**: Click **Cancel** → open **System Settings → Privacy & Security** → scroll down and click **Open Anyway**;
  2. **Terminal one-liner** (after dragging to Applications):
     ```bash
     xattr -cr /Applications/Kausal.app
     ```
- **Windows (SmartScreen "Windows protected your PC")**:
  - Click **More info** → click **Run anyway** to start the installer.

> Every release binary is built publicly on GitHub Actions with verifiable checksums in `SHA256SUMS.txt`.

</details>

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
Native Desktop App (Tauri 2) / Browser (React + KaTeX + 4-Tab Research Canvas)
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
