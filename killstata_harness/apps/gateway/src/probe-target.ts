// 自检的私有固定目标；仅捕获身份，不授予运行权限或预算。
import { createHash } from "node:crypto"
import path from "node:path"
import { captureProbeCredential, probeCredentialInfo, resolveUpstreamConfig, upstreamRuntimeFields } from "./settings"
import { providerDefaultProtocol } from "./providers"
import { anthropicMessagesURL } from "../../../packages/model-adapter/src/translate-anthropic"
import type { RuntimeIdentity } from "./runtime-identity"
import { EXPERIMENT_PROVIDER_IDS, type ExperimentProviderId, type GatewayExperiment } from "./gateway-experiment"
import type { Upstream } from "../../../packages/model-adapter/src/server"
import type { AdapterAccounting } from "../../../packages/model-adapter/src/accounting"

type RuntimeProbe = { read(): Promise<RuntimeIdentity>; checkCurrent(): boolean }
type Runtime = Extract<RuntimeIdentity, { availability: "available" }>
type Info = { availability: "available"; bindingId: string; providerId: string; modelId: string }
type Reason = "invalid_source" | "runtime_unavailable" | "config_unavailable" | "credential_unavailable" | "credential_missing" | "binding_mismatch" | "target_changed"
type Unavailable = { availability: "unavailable"; reasonCode: Reason }
export type CapturedTarget = Info & { upstream: Readonly<Upstream>; accounting?: AdapterAccounting; deniedRoots: readonly string[]; expectedCodexVersion: string; isCurrent(): boolean }
type Snapshot = { info: Info; upstream: Upstream; generation: string; runtime: Runtime }
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const unavailable = (reasonCode: Reason): Unavailable => ({ availability: "unavailable", reasonCode })
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096 && v.trim() === v && !/[\x00-\x1f\x7f]/.test(v)
const controlled = new Set(["model", "messages", "tools", "tool_choice", "stream", "stream_options", "max_tokens", "max_completion_tokens", "max_output_tokens"])
const secretField = (key: string) => ["__proto__", "prototype", "constructor", "apikey", "authorization", "credentials", "password", "secret", "accesstoken", "refreshtoken"].includes(key.toLowerCase().replaceAll(/[-_]/g, "")) || key === "__proto__"
function properties(value: object) {
  if (Object.getOwnPropertySymbols(value).length) throw Error("invalid properties")
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const [key, d] of Object.entries(descriptors)) if (!(Array.isArray(value) && key === "length") && (!d.enumerable || !Object.hasOwn(d, "value"))) throw Error("invalid properties")
  return descriptors
}
function dataValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (descriptor && !Object.hasOwn(descriptor, "value")) throw Error("invalid protocol property")
  return descriptor?.value
}
function extraCopy(value: unknown): Record<string, unknown> {
  let nodes = 0
  const seen = new Set<object>()
  function copy(v: unknown, depth: number): Json {
    if (++nodes > 4096 || depth > 16) throw Error("extra body limit")
    if (typeof v === "string" && Buffer.byteLength(v, "utf8") > 16384) throw Error("extra body limit")
    if (v === null || typeof v === "boolean" || typeof v === "string") return v
    if (typeof v === "number" && Number.isFinite(v)) return v
    if (!v || typeof v !== "object" || seen.has(v)) throw Error("invalid extra body")
    const array = Array.isArray(v)
    if (Object.getPrototypeOf(v) !== (array ? Array.prototype : Object.prototype)) throw Error("invalid extra body")
    seen.add(v); const descriptors = properties(v)
    let result: Json
    if (array) {
      const size = (v as unknown[]).length
      if (size > 4096 || Object.keys(descriptors).length !== size + 1) throw Error("invalid array")
      result = Array.from({ length: size }, (_, i) => { const d = descriptors[String(i)]; if (!d) throw Error("invalid array"); return copy(d.value, depth + 1) })
    } else {
      const object: Record<string, Json> = {}
      for (const [key, d] of Object.entries(descriptors)) {
        if (Buffer.byteLength(key, "utf8") > 16384 || secretField(key) || depth === 0 && controlled.has(key)) throw Error("controlled extra body")
        object[key] = copy(d.value, depth + 1)
      }
      result = object
    }
    seen.delete(v); return Object.freeze(result) as Json
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid extra body")
  const result = copy(value, 0) as Record<string, unknown>
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 16384) throw Error("extra body limit")
  return result
}
function upstreamCopy(value: Upstream, withKey: boolean): Upstream {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw Error("invalid upstream")
  const descriptors = properties(value), result: Record<string, unknown> = {}
  for (const [key, d] of Object.entries(descriptors)) {
    const v = d.value
    if (!["baseURL", "apiKey", "model", "imageInput", "maxTokensField", "extraBody", "protocol", "reasoningEffort", "reasoningDialect"].includes(key)) throw Error("invalid upstream field")
    if (key === "apiKey" && !withKey) throw Error("unexpected credential")
    result[key] = key === "extraBody" && v !== undefined ? extraCopy(v) : v
  }
  if (!text(result.baseURL) || !text(result.model)) throw Error("invalid route")
  const url = new URL(result.baseURL)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw Error("invalid route")
  if (result.imageInput !== undefined && typeof result.imageInput !== "boolean") throw Error("invalid image option")
  if (result.maxTokensField !== undefined && result.maxTokensField !== "max_tokens" && result.maxTokensField !== "max_completion_tokens") throw Error("invalid token option")
  if (result.protocol !== undefined && result.protocol !== "openai-completions" && result.protocol !== "anthropic-messages") throw Error("invalid protocol option")
  if (result.reasoningEffort !== undefined && result.reasoningEffort !== null && !(["off", "minimal", "low", "medium", "high", "max"] as readonly unknown[]).includes(result.reasoningEffort)) throw Error("invalid effort option")
  if (result.reasoningDialect !== undefined && !(["none", "deepseek", "openai-effort", "anthropic-adaptive", "dashscope", "thinking-toggle"] as readonly unknown[]).includes(result.reasoningDialect)) throw Error("invalid dialect option")
  if (withKey && (typeof result.apiKey !== "string" || result.apiKey === "")) throw Error("invalid credential")
  return Object.freeze(result) as Upstream
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  return value
}
function runtimeCopy(value: RuntimeIdentity): Runtime {
  if (value.availability !== "available" || !["dev_source", "release_bundle"].includes(value.mode) || !/^[a-f0-9]{64}$/.test(value.adapterDigest) || !/^[a-f0-9]{64}$/.test(value.codexDigest) || !text(value.codexVersion) || !text(value.bunVersion)) throw Error("invalid runtime")
  return { availability: "available", mode: value.mode, adapterDigest: value.adapterDigest, codexDigest: value.codexDigest, codexVersion: value.codexVersion, bunVersion: value.bunVersion }
}
function infoFor(upstream: Upstream, providerId: string, generation: string, runtime: Runtime, probeVersion: string): Info {
  const proto = upstream.protocol ?? "openai-completions"
  const endpoint = proto === "anthropic-messages" ? anthropicMessagesURL(upstream.baseURL) : upstream.baseURL.replace(/\/$/, "") + "/chat/completions"
  const extraProto = proto !== "openai-completions" || upstream.reasoningEffort != null
    ? { protocol: proto, reasoningEffort: upstream.reasoningEffort ?? null, reasoningDialect: upstream.reasoningDialect ?? "none" }
    : {}
  const descriptor = { schema: "killstata_probe_target", version: 1, endpoint, providerId, modelId: upstream.model!, maxTokensField: upstream.maxTokensField ?? "max_tokens", imageInput: upstream.imageInput ?? true, extraBody: upstream.extraBody ?? {}, ...extraProto, runtime, probeVersion, generation }
  const bindingId = createHash("sha256").update(JSON.stringify(canonical(descriptor)), "utf8").digest("hex")
  return { availability: "available", bindingId, providerId, modelId: upstream.model! }
}
// 保留字段缺省、undefined和键序；只在私有内存比较key，绝不将其送入摘要。
function sameUpstream(a: Upstream, b: Upstream): boolean {
  const keys = Object.keys(a)
  return JSON.stringify(keys) === JSON.stringify(Object.keys(b)) && keys.every(key => key === "apiKey" ? a.apiKey === b.apiKey : JSON.stringify(a[key as keyof Upstream]) === JSON.stringify(b[key as keyof Upstream]))
}

export function createProbeTargetSource(options: { runtime: RuntimeProbe; bootId: string; probeVersion: string; experiment?: GatewayExperiment }) {
  const { runtime, bootId, probeVersion } = options, experimentMode = options.experiment !== undefined
  let experiment: { context: GatewayExperiment; providerId: ExperimentProviderId; upstreamRef: Upstream; upstream: Upstream; accounting: AdapterAccounting; cap: number; reserve: AdapterAccounting["reserve"]; settle: AdapterAccounting["settle"]; controlDir: string } | undefined
  let experimentChanged = false
  let observedBinding: string | undefined, revision = 0
  const observe = (value: Snapshot | Unavailable) => {
    const binding = "info" in value ? value.info.bindingId : undefined
    if (binding !== observedBinding) { observedBinding = binding; revision++ }
    return value
  }
  const validSource = typeof bootId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(bootId) && text(probeVersion)
  if (experimentMode) {
    try {
      const context = options.experiment!
      const providerId = context.providerId === undefined ? "deepseek" : context.providerId
      if (!(EXPERIMENT_PROVIDER_IDS as readonly string[]).includes(providerId)) throw Error("invalid experiment provider")
      const upstream = upstreamCopy(context.upstream, true), accounting = context.accounting, controlDir = context.controlDir
      if (!accounting || !Number.isSafeInteger(accounting.maxOutputTokens) || accounting.maxOutputTokens <= 0 || typeof accounting.reserve !== "function" || typeof accounting.settle !== "function" || !text(controlDir) || !path.isAbsolute(controlDir)) throw Error("invalid experiment")
      experiment = { context, providerId, upstreamRef: context.upstream, upstream, accounting, cap: accounting.maxOutputTokens, reserve: accounting.reserve, settle: accounting.settle, controlDir }
    } catch { experimentChanged = true }
  }
  function experimentCurrent(): boolean {
    if (experimentChanged || !experiment) return false
    try {
      const e = experiment, now = options.experiment
      if (now !== e.context || (now.providerId === undefined ? "deepseek" : now.providerId) !== e.providerId || now.upstream !== e.upstreamRef || now.accounting !== e.accounting || now.controlDir !== e.controlDir || e.accounting.maxOutputTokens !== e.cap || e.accounting.reserve !== e.reserve || e.accounting.settle !== e.settle || !sameUpstream(upstreamCopy(now.upstream, true), e.upstream)) experimentChanged = true
    } catch { experimentChanged = true }
    return !experimentChanged
  }
  function snapshot(facts: Runtime): Snapshot | Unavailable {
    if (!validSource) return unavailable("invalid_source")
    if (!runtime.checkCurrent()) return unavailable("runtime_unavailable")
    if (experimentMode) {
      if (!experimentCurrent()) return unavailable("target_changed")
      const upstream = experiment!.upstream, generation = "experiment-boot:" + bootId
      return { upstream, generation, runtime: facts, info: infoFor(upstream, experiment!.providerId, generation, facts, probeVersion) }
    }
    let upstream: Upstream, providerId: string
    try {
      const u = resolveUpstreamConfig(); providerId = u.provider.id
      if (!text(providerId)) throw Error("invalid provider")
      const proto = u.settings.protocol ?? providerDefaultProtocol(u.provider)
      const rawExtra = dataValue(u.provider, "extraBody")
      const allowedProtos = dataValue(u.provider, "extraBodyProtocols")
      const extraBody = Array.isArray(allowedProtos) && !allowedProtos.includes(proto) ? undefined : rawExtra
      upstream = upstreamCopy({ baseURL: u.baseURL, model: u.settings.model, imageInput: u.images, maxTokensField: dataValue(u.provider, "maxTokensField"), extraBody, ...upstreamRuntimeFields(u) } as Upstream, false)
    } catch { return unavailable("config_unavailable") }
    const credential = probeCredentialInfo(providerId, bootId)
    if (credential.availability !== "available") return unavailable("credential_unavailable")
    if (!credential.configured || !credential.generation) return unavailable("credential_missing")
    if (!runtime.checkCurrent()) return unavailable("runtime_unavailable")
    return { upstream, generation: credential.generation, runtime: facts, info: infoFor(upstream, providerId, credential.generation, facts, probeVersion) }
  }
  async function read(): Promise<Snapshot | Unavailable> {
    try {
      if (!validSource) return observe(unavailable("invalid_source"))
      const facts = runtimeCopy(await runtime.read())
      return observe(snapshot(facts))
    } catch { return observe(unavailable("runtime_unavailable")) }
  }
  return {
    async metadata(): Promise<Info | Unavailable> { const value = await read(); return "info" in value ? { ...value.info } : value },
    async capture(expectedBindingId: string): Promise<CapturedTarget | Unavailable> {
      try {
        if (typeof expectedBindingId !== "string" || !/^[a-f0-9]{64}$/.test(expectedBindingId)) return unavailable("binding_mismatch")
        const before = await read()
        if (!("info" in before)) return before
        if (before.info.bindingId !== expectedBindingId) return unavailable("binding_mismatch")
        let upstream: Upstream
        if (experimentMode) upstream = before.upstream
        else {
          const credential = captureProbeCredential(before.info.providerId, bootId)
          if (credential.availability !== "available" || !credential.configured || !credential.key || credential.generation !== before.generation) { observe(unavailable("target_changed")); return unavailable("target_changed") }
          // 与普通Gateway resolver相同的字段顺序。
          upstream = upstreamCopy({
            baseURL: before.upstream.baseURL,
            apiKey: credential.key,
            model: before.upstream.model,
            imageInput: before.upstream.imageInput,
            maxTokensField: before.upstream.maxTokensField,
            extraBody: before.upstream.extraBody,
            ...(Object.hasOwn(before.upstream, "protocol") ? { protocol: before.upstream.protocol } : {}),
            ...(Object.hasOwn(before.upstream, "reasoningEffort") ? { reasoningEffort: before.upstream.reasoningEffort } : {}),
            ...(Object.hasOwn(before.upstream, "reasoningDialect") ? { reasoningDialect: before.upstream.reasoningDialect } : {}),
          }, true)
        }
        const after = await read()
        if (!("info" in after) || after.info.bindingId !== expectedBindingId) return unavailable("target_changed")
        let current = true
        const capturedRevision = revision
        return { ...before.info, upstream, ...(experimentMode ? { accounting: experiment!.accounting } : {}), deniedRoots: Object.freeze(experimentMode ? [experiment!.controlDir] : []), expectedCodexVersion: before.runtime.codexVersion,
          isCurrent() {
            if (current) { try { observe(snapshot(before.runtime)) } catch { observe(unavailable("target_changed")) } }
            current = current && revision === capturedRevision
            return current
          } }
      } catch { observe(unavailable("credential_unavailable")); return unavailable("credential_unavailable") }
    },
  }
}
