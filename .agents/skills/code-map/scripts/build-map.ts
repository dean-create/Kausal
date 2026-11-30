#!/usr/bin/env bun
/**
 * 极简代码知识图谱生成器：扫描 killstata_harness 核心源码的文件级关系，
 * 输出零外部依赖的离线单文件 HTML：killstata_harness/code-map.html。
 */
import { execSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

type GroupId =
  | "apps/web"
  | "apps/gateway"
  | "packages/contract"
  | "packages/codex-client"
  | "packages/model-adapter"
  | "packages/launcher"
  | "engine"
  | "scripts"

type NodeItem = {
  id: string
  label: string
  group: GroupId
  ext: string
  lines: number
}

type EdgeItem = {
  source: string
  target: string
  kind: "import" | "bridge"
}

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..")
const HARNESS_ROOT = path.join(REPO_ROOT, "killstata_harness")
const OUT_FILE = path.join(HARNESS_ROOT, "code-map.html")

const SCAN_ROOTS = ["apps", "packages", "engine/src", "scripts"]
const EXCLUDE_DIRS = new Set(["node_modules", "dist", "generated", "test", "tests", "e2e", "__pycache__", ".pytest_cache"])
const ALLOWED_EXTS = new Set([".ts", ".tsx", ".py"])

const GROUPS: Record<GroupId, { label: string; color: string }> = {
  "apps/web": { label: "Web 前端", color: "#3b82f6" },
  "apps/gateway": { label: "Gateway 网关", color: "#10b981" },
  "packages/contract": { label: "Contract 契约", color: "#f59e0b" },
  "packages/codex-client": { label: "Codex 客户端", color: "#8b5cf6" },
  "packages/model-adapter": { label: "Model 适配层", color: "#ec4899" },
  "packages/launcher": { label: "Launcher 启动器", color: "#06b6d4" },
  engine: { label: "Python 计量引擎", color: "#ef4444" },
  scripts: { label: "Scripts 脚本", color: "#64748b" },
}

function classifyGroup(rel: string): GroupId {
  if (rel.startsWith("apps/web/")) return "apps/web"
  if (rel.startsWith("apps/gateway/")) return "apps/gateway"
  if (rel.startsWith("packages/contract/")) return "packages/contract"
  if (rel.startsWith("packages/codex-client/")) return "packages/codex-client"
  if (rel.startsWith("packages/model-adapter/")) return "packages/model-adapter"
  if (rel.startsWith("packages/launcher/")) return "packages/launcher"
  if (rel.startsWith("engine/")) return "engine"
  return "scripts"
}

function walk(dir: string, out: string[]) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue
      walk(full, out)
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name)
      if (!ALLOWED_EXTS.has(ext)) continue
      if (entry.name.includes(".test.") || entry.name.endsWith("_test.py") || entry.name.startsWith("test_")) continue
      out.push(full)
    }
  }
}

function resolveTsTarget(fromAbs: string, spec: string, known: Set<string>): string | null {
  if (!spec.startsWith(".")) return null
  const base = path.resolve(path.dirname(fromAbs), spec)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) {
      const rel = path.relative(HARNESS_ROOT, c).split(path.sep).join("/")
      if (known.has(rel)) return rel
    }
  }
  return null
}

function resolvePyModule(modPath: string, fromAbs: string, known: Set<string>): string | null {
  const engineSrc = path.join(HARNESS_ROOT, "engine/src")
  if (modPath.startsWith(".")) {
    let up = 0
    while (modPath[up] === ".") up++
    let baseDir = path.dirname(fromAbs)
    for (let i = 1; i < up; i++) baseDir = path.dirname(baseDir)
    const rest = modPath.slice(up).replace(/\./g, "/")
    const targetBase = rest ? path.join(baseDir, rest) : baseDir
    for (const c of [`${targetBase}.py`, path.join(targetBase, "__init__.py")]) {
      const rel = path.relative(HARNESS_ROOT, c).split(path.sep).join("/")
      if (known.has(rel)) return rel
    }
    return null
  }
  if (modPath.startsWith("killstata_econometrics_engine")) {
    const parts = modPath.split(".")
    const targetBase = path.join(engineSrc, ...parts)
    for (const c of [`${targetBase}.py`, path.join(targetBase, "__init__.py")]) {
      const rel = path.relative(HARNESS_ROOT, c).split(path.sep).join("/")
      if (known.has(rel)) return rel
    }
  }
  return null
}

function extractEdges(files: string[]): EdgeItem[] {
  const known = new Set(files.map((f) => path.relative(HARNESS_ROOT, f).split(path.sep).join("/")))
  const edgeMap = new Map<string, EdgeItem>()

  const addEdge = (source: string, target: string, kind: "import" | "bridge") => {
    if (!target || source === target || !known.has(target)) return
    const key = `${source}-->${target}:${kind}`
    if (!edgeMap.has(key)) edgeMap.set(key, { source, target, kind })
  }

  for (const abs of files) {
    const rel = path.relative(HARNESS_ROOT, abs).split(path.sep).join("/")
    const ext = path.extname(abs)
    const content = readFileSync(abs, "utf8")

    if (ext === ".ts" || ext === ".tsx") {
      // 静态 import / export ... from "..." 与动态相对 import("...")
      const tsRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g
      for (const m of content.matchAll(tsRe)) {
        const spec = m[1] || m[2]
        if (!spec) continue
        const target = resolveTsTarget(abs, spec, known)
        if (target) addEdge(rel, target, "import")
      }

      // 跨语言调用边界：Gateway / 脚本调用 killstata_econometrics_engine.<mod> 或引用 src/killstata_econometrics_engine/<file>.py
      const pyModRe = /killstata_econometrics_engine\.([a-zA-Z0-9_]+)/g
      for (const m of content.matchAll(pyModRe)) {
        const mod = m[1]
        const target = resolvePyModule(`killstata_econometrics_engine.${mod}`, abs, known)
        if (target) addEdge(rel, target, "bridge")
      }
      const pyFileRe = /src\/killstata_econometrics_engine\/([a-zA-Z0-9_]+\.py)/g
      for (const m of content.matchAll(pyFileRe)) {
        const target = `engine/src/killstata_econometrics_engine/${m[1]}`
        if (known.has(target)) addEdge(rel, target, "bridge")
      }
    } else if (ext === ".py") {
      const fromRe = /^\s*from\s+(\.+[a-zA-Z0-9_\.]*|killstata_econometrics_engine(?:\.[a-zA-Z0-9_]+)*)\s+import\s+([^\n#]+)/gm
      for (const m of content.matchAll(fromRe)) {
        const baseMod = m[1]
        const target = resolvePyModule(baseMod, abs, known)
        if (target) addEdge(rel, target, "import")
        // 处理 from . import a, b
        if (baseMod === "." || baseMod === "..") {
          for (const item of m[2].split(",")) {
            const name = item.trim().split(/\s+as\s+/)[0].trim()
            if (/^[a-zA-Z0-9_]+$/.test(name)) {
              const sub = resolvePyModule(`${baseMod}${name}`, abs, known)
              if (sub) addEdge(rel, sub, "import")
            }
          }
        }
      }
      const impRe = /^\s*import\s+(killstata_econometrics_engine\.[a-zA-Z0-9_\.]+)/gm
      for (const m of content.matchAll(impRe)) {
        const target = resolvePyModule(m[1], abs, known)
        if (target) addEdge(rel, target, "import")
      }
    }
  }

  return Array.from(edgeMap.values())
}

function getGitHead(): string {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

function buildHtml(nodes: NodeItem[], edges: EdgeItem[], head: string): string {
  const payload = JSON.stringify({
    meta: { generatedAt: new Date().toISOString().slice(0, 19).replace("T", " "), commit: head, nodeCount: nodes.length, edgeCount: edges.length },
    groups: GROUPS,
    nodes,
    edges,
  }).replace(/<\//g, "<\\/")

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>KillStata Harness 代码图谱</title>
<style>
  :root {
    --bg: #0f1115; --panel: #171a21; --border: #262b36;
    --text: #e6e9ef; --muted: #8b949e; --accent: #3b82f6;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  header { height: 48px; background: var(--panel); border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 12px; padding: 0 16px; flex-shrink: 0; }
  header h1 { font-size: 14px; font-weight: 600; white-space: nowrap; }
  .meta { font-size: 12px; color: var(--muted); white-space: nowrap; }
  #search { background: var(--bg); border: 1px solid var(--border); color: var(--text); padding: 5px 10px; border-radius: 6px; font-size: 13px; width: 220px; outline: none; }
  #search:focus { border-color: var(--accent); }
  .legends { display: flex; gap: 6px; overflow-x: auto; flex: 1; align-items: center; }
  .chip { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg); color: var(--text); cursor: pointer; user-select: none; white-space: nowrap; opacity: 1; }
  .chip.off { opacity: 0.35; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  button.btn { background: var(--bg); border: 1px solid var(--border); color: var(--text); padding: 4px 10px; border-radius: 6px; font-size: 12px; cursor: pointer; white-space: nowrap; }
  button.btn:hover { border-color: var(--muted); }
  main { position: relative; flex: 1; overflow: hidden; }
  canvas { display: block; width: 100%; height: 100%; cursor: grab; }
  canvas:active { cursor: grabbing; }
  #tooltip { position: absolute; pointer-events: none; background: rgba(23,26,33,0.95); border: 1px solid var(--border); padding: 6px 10px; border-radius: 6px; font-size: 12px; display: none; z-index: 10; max-width: 360px; word-break: break-all; }
  #drawer { position: absolute; top: 12px; right: 12px; width: 320px; max-height: calc(100% - 24px); background: rgba(23,26,33,0.96); border: 1px solid var(--border); border-radius: 8px; padding: 14px; overflow-y: auto; display: none; z-index: 5; backdrop-filter: blur(8px); }
  #drawer h2 { font-size: 13px; word-break: break-all; margin-bottom: 4px; }
  #drawer .sub { font-size: 11px; color: var(--muted); margin-bottom: 12px; }
  #drawer h3 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 12px 0 6px; }
  #drawer ul { list-style: none; display: flex; flex-direction: column; gap: 4px; }
  #drawer li { font-size: 12px; padding: 4px 6px; border-radius: 4px; background: var(--bg); cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 6px; word-break: break-all; }
  #drawer li:hover { background: #222733; }
  .badge { font-size: 10px; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted); flex-shrink: 0; }
  .hint { position: absolute; left: 14px; bottom: 12px; font-size: 11px; color: var(--muted); pointer-events: none; }
</style>
</head>
<body>
<header>
  <h1>KillStata Harness 代码图谱</h1>
  <span class="meta" id="meta"></span>
  <input id="search" type="search" placeholder="搜索文件名或路径..." />
  <div class="legends" id="legends"></div>
  <button class="btn" id="resetBtn">重置视图</button>
</header>
<main>
  <canvas id="cv"></canvas>
  <div id="tooltip"></div>
  <aside id="drawer">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
      <h2 id="dTitle"></h2>
      <button class="btn" id="closeDrawer" style="padding:2px 6px;font-size:11px;">×</button>
    </div>
    <div class="sub" id="dSub"></div>
    <h3 id="dInTitle"></h3>
    <ul id="dIn"></ul>
    <h3 id="dOutTitle"></h3>
    <ul id="dOut"></ul>
  </aside>
  <div class="hint">拖拽节点或画布 · 滚轮缩放 · 点击文件高亮上下游 · 实线=import · 虚线=跨语言调用</div>
</main>
<script>
const DATA = ${payload};
const { meta, groups, nodes, edges } = DATA;
document.getElementById("meta").textContent = meta.nodeCount + " 文件 · " + meta.edgeCount + " 边 · " + meta.commit;

const enabledGroups = new Set(Object.keys(groups));
const legendsEl = document.getElementById("legends");
for (const [gid, g] of Object.entries(groups)) {
  const chip = document.createElement("span");
  chip.className = "chip";
  chip.innerHTML = '<span class="dot" style="background:' + g.color + '"></span>' + g.label;
  chip.onclick = () => {
    if (enabledGroups.has(gid)) enabledGroups.delete(gid); else enabledGroups.add(gid);
    chip.classList.toggle("off", !enabledGroups.has(gid));
    draw();
  };
  legendsEl.appendChild(chip);
}

const nodeById = new Map();
const inMap = new Map();
const outMap = new Map();
const degreeMap = new Map();

// 按子系统预设聚类中心，让初始布局自然分簇
const groupKeys = Object.keys(groups);
const groupCenters = {};
groupKeys.forEach((k, i) => {
  const ang = (i / groupKeys.length) * Math.PI * 2;
  groupCenters[k] = { x: Math.cos(ang) * 260, y: Math.sin(ang) * 260 };
});

nodes.forEach((n, idx) => {
  const c = groupCenters[n.group] || { x: 0, y: 0 };
  const jitter = (idx * 137.5) % 360;
  n.x = c.x + Math.cos(jitter) * 80;
  n.y = c.y + Math.sin(jitter) * 80;
  n.vx = 0; n.vy = 0;
  nodeById.set(n.id, n);
  inMap.set(n.id, []);
  outMap.set(n.id, []);
  degreeMap.set(n.id, 0);
});

edges.forEach((e) => {
  if (outMap.has(e.source) && inMap.has(e.target)) {
    outMap.get(e.source).push({ id: e.target, kind: e.kind });
    inMap.get(e.target).push({ id: e.source, kind: e.kind });
    degreeMap.set(e.source, degreeMap.get(e.source) + 1);
    degreeMap.set(e.target, degreeMap.get(e.target) + 1);
  }
});

// 离线预计算 160 步力导向稳定布局，打开即呈现清晰分簇
for (let step = 0; step < 160; step++) {
  const alpha = 1 - step / 160;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    // 向所属子系统中心微弱聚合
    const c = groupCenters[a.group];
    a.vx += (c.x - a.x) * 0.015 * alpha;
    a.vy += (c.y - a.y) * 0.015 * alpha;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const dx = a.x - b.x, dy = a.y - b.y;
      const d2 = dx * dx + dy * dy + 1;
      if (d2 > 90000) continue;
      const f = (1200 / d2) * alpha;
      const fx = dx * f, fy = dy * f;
      a.vx += fx; a.vy += fy;
      b.vx -= fx; b.vy -= fy;
    }
  }
  for (const e of edges) {
    const s = nodeById.get(e.source), t = nodeById.get(e.target);
    if (!s || !t) continue;
    const dx = t.x - s.x, dy = t.y - s.y;
    const dist = Math.hypot(dx, dy) || 1;
    const targetLen = s.group === t.group ? 48 : 140;
    const k = (dist - targetLen) * 0.03 * alpha;
    const fx = (dx / dist) * k, fy = (dy / dist) * k;
    s.vx += fx; s.vy += fy;
    t.vx -= fx; t.vy -= fy;
  }
  for (const n of nodes) {
    n.x += n.vx * 0.8; n.y += n.vy * 0.8;
    n.vx *= 0.65; n.vy *= 0.65;
  }
}

const cv = document.getElementById("cv");
const ctx = cv.getContext("2d");
let W = 0, H = 0, dpr = window.devicePixelRatio || 1;
let cam = { x: 0, y: 0, z: 1 };
let selectedId = null, hoverId = null, searchQuery = "";

function resize() {
  const rect = cv.parentElement.getBoundingClientRect();
  W = rect.width; H = rect.height;
  cv.width = W * dpr; cv.height = H * dpr;
  draw();
}
window.addEventListener("resize", resize);

function worldToScreen(wx, wy) {
  return { x: (wx - cam.x) * cam.z + W / 2, y: (wy - cam.y) * cam.z + H / 2 };
}
function screenToWorld(sx, sy) {
  return { x: (sx - W / 2) / cam.z + cam.x, y: (sy - H / 2) / cam.z + cam.y };
}
function nodeRadius(n) {
  return 4 + Math.min(8, Math.sqrt(degreeMap.get(n.id) || 0) * 1.4);
}

function getFocusSet() {
  if (!selectedId) return null;
  const set = new Set([selectedId]);
  for (const x of (inMap.get(selectedId) || [])) set.add(x.id);
  for (const x of (outMap.get(selectedId) || [])) set.add(x.id);
  return set;
}

function draw() {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const focus = getFocusSet();
  const q = searchQuery.trim().toLowerCase();

  // 画边
  for (const e of edges) {
    const s = nodeById.get(e.source), t = nodeById.get(e.target);
    if (!s || !t || !enabledGroups.has(s.group) || !enabledGroups.has(t.group)) continue;
    const isRel = focus && (e.source === selectedId || e.target === selectedId);
    if (focus && !isRel) continue;
    const ps = worldToScreen(s.x, s.y), pt = worldToScreen(t.x, t.y);
    ctx.beginPath();
    ctx.setLineDash(e.kind === "bridge" ? [4, 4] : []);
    ctx.strokeStyle = isRel ? (e.target === selectedId ? "#38bdf8" : "#fb923c") : "rgba(148,163,184,0.16)";
    ctx.lineWidth = isRel ? 1.6 : 1;
    ctx.moveTo(ps.x, ps.y);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // 画节点
  for (const n of nodes) {
    if (!enabledGroups.has(n.group)) continue;
    const p = worldToScreen(n.x, n.y);
    if (p.x < -40 || p.x > W + 40 || p.y < -40 || p.y > H + 40) continue;
    const r = nodeRadius(n) * Math.max(0.75, Math.min(1.4, cam.z));
    const matchSearch = !q || n.id.toLowerCase().includes(q);
    const inFocus = !focus || focus.has(n.id);
    const alpha = (matchSearch && inFocus) ? 1 : 0.14;

    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = groups[n.group].color;
    ctx.fill();
    if (n.id === selectedId || n.id === hoverId || (q && matchSearch)) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    }

    if (cam.z > 0.85 || n.id === selectedId || n.id === hoverId || (q && matchSearch) || (degreeMap.get(n.id) || 0) >= 12) {
      ctx.font = "11px -apple-system, sans-serif";
      ctx.fillStyle = "#e6e9ef";
      ctx.fillText(n.label, p.x + r + 4, p.y + 3);
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}

function hitTest(sx, sy) {
  const w = screenToWorld(sx, sy);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (!enabledGroups.has(n.group)) continue;
    const r = nodeRadius(n) + 4 / cam.z;
    if (Math.hypot(n.x - w.x, n.y - w.y) <= r) return n;
  }
  return null;
}

function selectNode(id) {
  selectedId = id;
  const drawer = document.getElementById("drawer");
  if (!id) { drawer.style.display = "none"; draw(); return; }
  const n = nodeById.get(id);
  document.getElementById("dTitle").textContent = n.id;
  document.getElementById("dSub").textContent = groups[n.group].label + " · " + n.lines + " 行";

  const renderList = (elId, titleId, titleText, items) => {
    document.getElementById(titleId).textContent = titleText + " (" + items.length + ")";
    const ul = document.getElementById(elId);
    ul.innerHTML = "";
    items.slice().sort((a, b) => a.id.localeCompare(b.id)).forEach((item) => {
      const li = document.createElement("li");
      const span = document.createElement("span");
      span.textContent = item.id;
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = item.kind === "bridge" ? "跨语言" : "import";
      li.appendChild(span); li.appendChild(badge);
      li.onclick = () => selectNode(item.id);
      ul.appendChild(li);
    });
  };

  renderList("dOut", "dOutTitle", "引入 / 调用了 (Imports)", outMap.get(id) || []);
  renderList("dIn", "dInTitle", "被谁引入 (Imported By)", inMap.get(id) || []);
  drawer.style.display = "block";
  draw();
}

let dragMode = null, dragNode = null, lastMouse = { x: 0, y: 0 }, moved = false;
cv.addEventListener("mousedown", (e) => {
  const hit = hitTest(e.offsetX, e.offsetY);
  lastMouse = { x: e.offsetX, y: e.offsetY };
  moved = false;
  if (hit) { dragMode = "node"; dragNode = hit; }
  else { dragMode = "pan"; }
});
window.addEventListener("mousemove", (e) => {
  const rect = cv.getBoundingClientRect();
  const ox = e.clientX - rect.left, oy = e.clientY - rect.top;
  if (dragMode === "node" && dragNode) {
    moved = true;
    dragNode.x += (ox - lastMouse.x) / cam.z;
    dragNode.y += (oy - lastMouse.y) / cam.z;
    lastMouse = { x: ox, y: oy };
    draw();
    return;
  }
  if (dragMode === "pan") {
    moved = true;
    cam.x -= (ox - lastMouse.x) / cam.z;
    cam.y -= (oy - lastMouse.y) / cam.z;
    lastMouse = { x: ox, y: oy };
    draw();
    return;
  }
  const hit = hitTest(ox, oy);
  hoverId = hit ? hit.id : null;
  const tip = document.getElementById("tooltip");
  if (hit) {
    tip.style.display = "block";
    tip.style.left = (ox + 12) + "px";
    tip.style.top = (oy + 12) + "px";
    tip.textContent = hit.id + " (" + (inMap.get(hit.id).length) + " 入 / " + (outMap.get(hit.id).length) + " 出)";
  } else {
    tip.style.display = "none";
  }
  draw();
});
window.addEventListener("mouseup", (e) => {
  if (!moved && e.target === cv) {
    const hit = hitTest(e.offsetX, e.offsetY);
    selectNode(hit ? hit.id : null);
  }
  dragMode = null; dragNode = null;
});
cv.addEventListener("wheel", (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.12 : 0.89;
  const before = screenToWorld(e.offsetX, e.offsetY);
  cam.z = Math.max(0.2, Math.min(4, cam.z * factor));
  const after = screenToWorld(e.offsetX, e.offsetY);
  cam.x += before.x - after.x;
  cam.y += before.y - after.y;
  draw();
}, { passive: false });

document.getElementById("search").addEventListener("input", (e) => { searchQuery = e.target.value; draw(); });
document.getElementById("closeDrawer").onclick = () => selectNode(null);
document.getElementById("resetBtn").onclick = () => { cam = { x: 0, y: 0, z: 1 }; selectNode(null); };
resize();
</script>
</body>
</html>
`
}

const files: string[] = []
for (const sub of SCAN_ROOTS) walk(path.join(HARNESS_ROOT, sub), files)
files.sort()

const nodes: NodeItem[] = files.map((abs) => {
  const rel = path.relative(HARNESS_ROOT, abs).split(path.sep).join("/")
  const lines = readFileSync(abs, "utf8").split("\n").length
  return {
    id: rel,
    label: path.basename(abs),
    group: classifyGroup(rel),
    ext: path.extname(abs),
    lines,
  }
})

const edges = extractEdges(files)
const html = buildHtml(nodes, edges, getGitHead())
writeFileSync(OUT_FILE, html, "utf8")
console.log(`code-map built: ${nodes.length} files, ${edges.length} edges -> ${path.relative(REPO_ROOT, OUT_FILE)}`)
