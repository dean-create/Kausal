import { afterAll, describe, expect, test } from "bun:test"
import { captureEnvSnapshot, isolateGatewayTestEnv, isolatePaths, restoreEnvSnapshot } from "./test-env-isolation"

describe("isolateGatewayTestEnv", () => {
  const outer = captureEnvSnapshot()
  process.env.KAUSAL_DATA_DIR = "/tmp/leaked-kausal-dir"
  process.env.KAUSAL_MODEL = "leaked-model"
  process.env.KAUSAL_EXTRA_TO_CLEAR = "drop-me"

  const snap = isolateGatewayTestEnv(
    {
      KILLSTATA_DATA_DIR: "/tmp/isolated-killstata-dir",
      KILLSTATA_MODEL: "isolated-model",
    },
    { clearKeys: ["KAUSAL_EXTRA_TO_CLEAR"] },
  )

  afterAll(() => {
    // isolateGatewayTestEnv 的 afterAll 会先还原到调用前的模拟值，这里再还原回文件启动前的真实宿主环境
    restoreEnvSnapshot(outer)
  })

  test("清除冲突 KAUSAL_* 别名并写入 overrides，快照记录调用前值", () => {
    expect(process.env.KILLSTATA_DATA_DIR).toBe("/tmp/isolated-killstata-dir")
    expect(process.env.KAUSAL_DATA_DIR).toBeUndefined()
    expect(process.env.KILLSTATA_MODEL).toBe("isolated-model")
    expect(process.env.KAUSAL_MODEL).toBeUndefined()
    expect(process.env.KAUSAL_EXTRA_TO_CLEAR).toBeUndefined()
    expect(snap.get("KAUSAL_DATA_DIR")).toBe("/tmp/leaked-kausal-dir")
    expect(snap.get("KAUSAL_MODEL")).toBe("leaked-model")
    expect(snap.get("KAUSAL_EXTRA_TO_CLEAR")).toBe("drop-me")
  })
})

describe("isolatePaths", () => {
  test("按属性描述符还原可变字段并完整保留 getter 属性", () => {
    let dynamicData = "/initial/data"
    const obj: {
      engine: string
      readonly data: string
      extra?: string
    } = {
      engine: "/initial/engine",
      get data() {
        return dynamicData
      },
    }

    const restore = isolatePaths(obj)
    obj.engine = "/mutated/engine"
    obj.extra = "/added"
    Object.defineProperty(obj, "data", { value: "/frozen-override", configurable: true, enumerable: true })

    expect(obj.engine).toBe("/mutated/engine")
    expect(obj.data).toBe("/frozen-override")
    expect(obj.extra).toBe("/added")

    restore()
    expect(obj.engine).toBe("/initial/engine")
    expect("extra" in obj).toBe(false)
    expect(Object.getOwnPropertyDescriptor(obj, "data")?.get).toBeTypeOf("function")
    dynamicData = "/updated/data"
    expect(obj.data).toBe("/updated/data")
  })
})
