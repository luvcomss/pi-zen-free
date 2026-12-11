// Bun shim for the zen provider.
//
// Pi runs on Node, and Zen's free tier gates on the TLS fingerprint: Node/curl
// get quota-429 even with a byte-identical body and headers, while Bun passes.
// So this shim runs under Bun, binds a local OpenAI-compatible endpoint, and is
// the only process that talks HTTPS to Zen. Pi (Node) points its OpenAI adapter
// at http://127.0.0.1:<port>/v1.
//
// The shim does the gate rewrites (stream, official prompt, tool padding),
// stamps the captured opencode 1.19.4 headers, rotates over the live lane pool
// on 429/5xx, remints the session after a refusal, and streams the SSE body
// straight back. It is a transport + shaping layer, not a protocol translator:
// Pi already speaks OpenAI chat-completions.

import { canonicalSessionID } from "./identity.js"
import { shapeRequest, officialPrompt } from "./shape.js"
import { liveProxies, configuredProxies } from "./lanes.js"

const PORT = Number(process.env.PI_ZEN_PORT || 8892)
const HOST = "127.0.0.1"
const UPSTREAM = process.env.PI_ZEN_UPSTREAM || "https://opencode.ai/inference/openai/v1/chat/completions"
const MODELS_URL = "https://opencode.ai/inference/openai/v1/models"
const CLIENT_UA = "opencode/1.19.4 ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4"
const MAX_ATTEMPTS = Math.max(1, Number(process.env.PI_ZEN_ATTEMPTS || 6))
const UPSTREAM_TIMEOUT_MS = Number(process.env.PI_ZEN_TIMEOUT_MS || 180000)
const FREE_LIMIT = /FreeUsageLimitError|free usage limit/i
const OVERLOADED = /overload|capacity|service unavailable|temporarily unavailable|try again/i

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

const log = (msg) => {
  if (process.env.PI_ZEN_QUIET === "1") return
  process.stderr.write(`[pi-zen ${new Date().toISOString()}] ${msg}\n`)
}

function requestID() {
  const hex = Array.from({ length: 12 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")
  const b62 = Array.from({ length: 13 }, () => B62[Math.floor(Math.random() * 62)]).join("")
  return `msg_${hex}001${b62}`
}

const newSession = (seed) => canonicalSessionID(seed || `sig:${Date.now()}:${Math.random()}`)

// One conversation keeps one session id across a turn so prompt-cache affinity
// holds; a refusal poisons it and we mint a fresh one (a refused id is sticky
// upstream forever). Keyed by the first user message so history edits reuse it.
function conversationKey(messages) {
  if (!Array.isArray(messages)) return "anon"
  for (const m of messages) {
    if (m?.role !== "user") continue
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content)
    if (text) return text.slice(0, 400)
  }
  return "anon"
}

const sessions = new Map()

function sessionFor(key) {
  let entry = sessions.get(key)
  if (!entry || entry.poisoned) {
    entry = { id: newSession(`conv:${key}:${Date.now()}`), poisoned: false }
    if (sessions.size >= 500) sessions.delete(sessions.keys().next().value)
    sessions.set(key, entry)
  } else {
    sessions.delete(key)
    sessions.set(key, entry)
  }
  return entry
}

function headers(session) {
  return {
    "content-type": "application/json",
    authorization: "Bearer public",
    "user-agent": CLIENT_UA,
    "x-opencode-client": "cli",
    "x-opencode-project": "global",
    "x-opencode-request": requestID(),
    "x-opencode-session": session,
    "x-opencode-session-id": session,
    accept: "*/*",
  }
}

const proxyOpt = (proxy) => (proxy ? { url: proxy, respectNoProxy: false } : undefined)

async function proxyPool() {
  try {
    const proxies = await liveProxies()
    return proxies.length ? proxies : [null]
  } catch {
    return [null]
  }
}

function nextProxy(pool, current) {
  if (pool.length <= 1) return pool[0]
  return pool[(pool.indexOf(current) + 1) % pool.length]
}

async function upstreamChat(body, signal) {
  const key = conversationKey(body.messages)
  let session = sessionFor(key)
  let pool = await proxyPool()
  let proxy = pool[0]
  let lastError = "no proxy"
  let lastStatus = 502

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) return { error: "client closed", status: 499 }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("upstream timeout")), UPSTREAM_TIMEOUT_MS)
    const onAbort = () => controller.abort(new Error("client closed"))
    signal?.addEventListener("abort", onAbort, { once: true })

    try {
      const res = await fetch(UPSTREAM, {
        method: "POST",
        headers: headers(session.id),
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
        proxy: proxyOpt(proxy),
      })

      if (process.env.PI_ZEN_DEBUG === "1") {
        log(`attempt ${attempt} proxy=${proxy || "direct"} status=${res.status} sess=${session.id} bodylen=${JSON.stringify(body).length}`)
        if (process.env.PI_ZEN_DUMP === "1") {
          try {
            const { writeFileSync } = await import("node:fs")
            const { tmpdir } = await import("node:os")
            const { join } = await import("node:path")
            writeFileSync(
              join(tmpdir(), `pi-zen-dump-${process.pid}-${attempt}.json`),
              JSON.stringify({ model: body.model, stream: body.stream, nTools: body.tools?.length, nMsgs: body.messages?.length, keys: Object.keys(body) }, null, 1),
            )
          } catch {}
        }
      }

      if (res.ok) {
        session.poisoned = false
        return { response: res }
      }

      const detail = await res.text().catch(() => "")
      lastStatus = res.status
      lastError = detail.slice(0, 200)

      if (res.status === 429) {
        const daily = FREE_LIMIT.test(detail)
        const transient = !daily && OVERLOADED.test(detail)
        if (!transient || daily) {
          session.poisoned = true
          session = sessionFor(key)
        }
        // A quota refusal is sticky on the session, not the IP-like lane: a
        // fresh session clears it. Retry the SAME lane when it is the only one
        // (a rotating r64 lane hands out a new source address per connection);
        // otherwise walk the configured pool so static lanes advance too.
        if (pool.length > 1) proxy = nextProxy(pool, proxy)
        await new Promise((r) => setTimeout(r, Math.min(1200, 150 * (attempt + 1))))
        continue
      }

      if (res.status === 502 || res.status === 503 || res.status === 504) {
        proxy = nextProxy(pool, proxy)
        await new Promise((r) => setTimeout(r, Math.min(800, 150 * (attempt + 1))))
        continue
      }

      return { response: res, detail }
    } catch (error) {
      if (signal?.aborted) return { error: "client closed", status: 499 }
      lastError = String(error?.message || error)
      proxy = nextProxy(pool, proxy)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }

  return { error: lastError, status: lastStatus || 503 }
}

function openAIError(status, message) {
  const type = status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : "api_error"
  return { error: { message, type, code: status } }
}

const json = (status, obj) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

// Request non-streaming upstream, reassemble the SSE into one chat.completion.
async function collapseToCompletion(upstream) {
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let id = "chatcmpl-zen"
  let model = ""
  let created = Math.floor(Date.now() / 1000)
  let content = ""
  let reasoning = ""
  const toolCalls = []
  let finish = "stop"
  let usage = null

  const consume = (data) => {
    if (data === "[DONE]") return
    let j
    try {
      j = JSON.parse(data)
    } catch {
      return
    }
    if (j.id) id = j.id
    if (j.model) model = j.model
    if (j.created) created = j.created
    if (j.usage) usage = j.usage
    const choice = j.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    if (typeof delta.reasoning === "string") reasoning += delta.reasoning
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0
        toolCalls[idx] = toolCalls[idx] || { id: tc.id || `call_${idx}`, type: "function", function: { name: "", arguments: "" } }
        if (tc.id) toolCalls[idx].id = tc.id
        if (tc.function?.name) toolCalls[idx].function.name += tc.function.name
        if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let nl
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line.startsWith("data:")) consume(line.slice(5).trim())
    }
  }

  const message = { role: "assistant", content: content || null }
  if (reasoning) message.reasoning_content = reasoning
  const calls = toolCalls.filter(Boolean)
  if (calls.length) message.tool_calls = calls

  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : finish }],
    ...(usage ? { usage } : {}),
  }
}

async function handleChat(req, res, signal) {
  let body
  try {
    body = await req.json()
  } catch {
    return json(400, openAIError(400, "invalid JSON body"))
  }

  const wantsStream = body.stream === true
  const shaped = shapeRequest(body, body.model, { cwd: process.env.PI_ZEN_CWD || process.cwd() })
  if (process.env.PI_ZEN_DEBUG === "1") {
    log(`req model=${body.model} stream=${wantsStream} syslen=${shaped.messages?.[0]?.content?.length || 0} tools=${shaped.tools?.length} toolnames=${(shaped.tools || []).map((t) => t.function?.name).join(",")}`)
  }
  const result = await upstreamChat(shaped, signal)

  if (result.error) {
    return json(result.status || 502, openAIError(result.status || 502, result.error))
  }

  const upstream = result.response
  if (wantsStream) {
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    })
  }

  try {
    return json(200, await collapseToCompletion(upstream))
  } catch (error) {
    return json(502, openAIError(502, `collapse failed: ${error?.message || error}`))
  }
}

async function handleModels() {
  let pool
  try {
    pool = await liveProxies()
  } catch {
    pool = []
  }
  pool = pool.length ? pool : [null]
  let lastError
  for (let i = 0; i < Math.min(pool.length, 4); i++) {
    try {
      const r = await fetch(MODELS_URL, {
        headers: {
          authorization: "Bearer public",
          "user-agent": CLIENT_UA,
          "x-opencode-client": "cli",
          "x-opencode-project": "global",
          accept: "*/*",
        },
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        proxy: proxyOpt(pool[i]),
      })
      if (!r.ok) {
        lastError = `catalog ${r.status}`
        continue
      }
      const doc = await r.json()
      const data = (doc.data || []).map((m) => ({ id: m.id, object: "model", owned_by: "opencode" }))
      return json(200, { object: "list", data })
    } catch (error) {
      lastError = String(error?.message || error)
    }
  }
  return json(502, openAIError(502, lastError || "catalog unavailable"))
}

export async function start() {
  if (globalThis.__piZenStarted) return globalThis.__piZenServer
  globalThis.__piZenStarted = true
  if (!officialPrompt()) log("warning: official prompt asset missing — the gate will likely refuse")
  if (!configuredProxies().length) {
    log("note: no PI_ZEN_PROXY / PI_ZEN_PROXIES set; using auto-detected r64 lane if present, else direct (likely 429 on a shared IP)")
  }

  let server
  try {
    server = Bun.serve({
      port: PORT,
      hostname: HOST,
      idleTimeout: 255,
      async fetch(req) {
        const url = new URL(req.url)
        const path = url.pathname
        if (req.method === "GET" && (path === "/health" || path === "/")) {
          return json(200, { ok: true, service: "pi-zen", runtime: `bun/${Bun.version}` })
        }
        if (req.method === "GET" && path.endsWith("/models")) return handleModels()
        if (req.method === "POST" && path.endsWith("/chat/completions")) {
          return handleChat(req, null, req.signal)
        }
        return json(404, openAIError(404, `no route ${req.method} ${path}`))
      },
    })
  } catch (error) {
    // Another instance already owns the port (Pi can load an extension in more
    // than one context and each spawns a shim). If a pi-zen is answering, this
    // process is redundant — exit cleanly instead of crashing.
    const healthyServer = await fetch(`http://${HOST}:${PORT}/health`, { signal: AbortSignal.timeout(1500) })
      .then((r) => r.ok)
      .catch(() => false)
    if (healthyServer) {
      log(`port ${PORT} already served by another pi-zen; exiting`)
      process.exit(0)
    }
    throw error
  }
  globalThis.__piZenServer = server
  // Record our pid so the extension can stop us later. We only reach here when
  // we own the port, so this pid is authoritative.
  const pidFile = process.env.PI_ZEN_PID_FILE
  if (pidFile) {
    try {
      const fs = await import("node:fs")
      const path = await import("node:path")
      fs.mkdirSync(path.dirname(pidFile), { recursive: true })
      fs.writeFileSync(pidFile, String(process.pid))
      const cleanup = () => {
        try {
          if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) fs.rmSync(pidFile, { force: true })
        } catch {}
      }
      process.once("exit", cleanup)
      process.once("SIGTERM", () => process.exit(0))
      process.once("SIGINT", () => process.exit(0))
    } catch {}
  }
  log(`listening on ${HOST}:${PORT}`)
  return server
}

if (import.meta.main) await start()
