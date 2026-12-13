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

export type GatewayTestEnvOptions = {
  /** 在 `afterAll` 同步调用 `mock.restore()`。 */
  restoreMocks?: boolean
  /** 额外需要清空的环境变量键（在写入 `overrides` 之前执行）。 */
  clearKeys?: readonly string[]
  /** 默认清除未在 `overrides` 中显式指定的 `KAUSAL_DATA_DIR`，避免宿主/前序测试覆盖 `KILLSTATA_DATA_DIR`。 */
  clearKausalDataDir?: boolean
}

/**
 * 面向 Gateway 测试文件的进程环境隔离护卫：
 * 先拍全量快照、自动清除与 `KILLSTATA_*` / `KAUSAL_*` 冲突的别名键并写入 `overrides`，
 * 在当前测试文件 `afterAll` 时精确还原全部环境变量。
 */
export function isolateGatewayTestEnv(
  overrides: Record<string, string | undefined> = {},
  options: GatewayTestEnvOptions = {},
): EnvSnapshot {
  const snapshot = captureEnvSnapshot()
  const explicitKeys = new Set(Object.keys(overrides))
  if (options.clearKausalDataDir !== false && !explicitKeys.has("KAUSAL_DATA_DIR")) {
    delete process.env.KAUSAL_DATA_DIR
  }
  if (options.clearKeys) {
    for (const key of options.clearKeys) {
      if (!explicitKeys.has(key)) delete process.env[key]
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key.startsWith("KILLSTATA_")) {
      const alias = `KAUSAL_${key.slice("KILLSTATA_".length)}`
      if (!explicitKeys.has(alias)) delete process.env[alias]
    } else if (key.startsWith("KAUSAL_")) {
      const alias = `KILLSTATA_${key.slice("KAUSAL_".length)}`
      if (!explicitKeys.has(alias)) delete process.env[alias]
    }
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  afterAll(() => {
    restoreEnvSnapshot(snapshot)
    if (options.restoreMocks) mock.restore()
  })
  return snapshot
}

/**
 * 快照并隔离 `config.ts` 的 `paths` 等可变单例对象（按属性描述符还原，完整保留 `get data()` / `get python()` 等 getter）。
 * 返回幂等的手动还原函数，并自动注册到当前测试文件 `afterAll`。
 */
export function isolatePaths<T extends object>(pathsObj: T): () => void {
  const descriptors = Object.getOwnPropertyDescriptors(pathsObj)
  const restore = () => {
    for (const key of Reflect.ownKeys(pathsObj)) {
      if (!Object.prototype.hasOwnProperty.call(descriptors, key)) {
        delete (pathsObj as Record<PropertyKey, unknown>)[key]
      }
    }
    for (const key of Reflect.ownKeys(descriptors)) {
      const desc = descriptors[key as keyof typeof descriptors]
      if (desc) Object.defineProperty(pathsObj, key, desc)
    }
  }
  afterAll(restore)
  return restore
}
