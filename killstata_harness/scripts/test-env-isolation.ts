// 跨测试文件进程环境变量隔离工具。
// 说明：经 Bun 1.4.5 实测，`bunfig.toml` `[test] preload` 中注册的顶层 `afterAll` 仅在整个进程
// 全部文件跑完后触发一次，不会在相邻测试文件之间运行；因此在文件顶层或用例内修改 `process.env`
// 的测试需直接调用 `isolateProcessEnv()`（将 `afterAll` 绑定到当前测试文件作用域）。
import { afterAll, mock } from "bun:test"

export type EnvSnapshot = Map<string, string | undefined>

export function captureEnvSnapshot(keys?: readonly string[]): EnvSnapshot {
  const snapshot: EnvSnapshot = new Map()
  if (keys) {
    for (const key of keys) snapshot.set(key, process.env[key])
    return snapshot
  }
  for (const [key, value] of Object.entries(process.env)) {
    snapshot.set(key, value)
  }
  return snapshot
}

export function restoreEnvSnapshot(snapshot: EnvSnapshot, keys?: readonly string[]): void {
  if (keys) {
    for (const key of keys) {
      const value = snapshot.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return
  }
  for (const key of Object.keys(process.env)) {
    if (!snapshot.has(key)) delete process.env[key]
  }
  for (const [key, value] of snapshot) {
    if (value === undefined) delete process.env[key]
    else if (process.env[key] !== value) process.env[key] = value
  }
}

/** 捕获当前 `process.env` 并在当前测试文件 `afterAll` 时精确还原，防止跨文件污染。 */
export function isolateProcessEnv(options: { keys?: readonly string[]; restoreMocks?: boolean } = {}): EnvSnapshot {
  const snapshot = captureEnvSnapshot(options.keys)
  afterAll(() => {
    restoreEnvSnapshot(snapshot, options.keys)
    if (options.restoreMocks) mock.restore()
  })
  return snapshot
}
