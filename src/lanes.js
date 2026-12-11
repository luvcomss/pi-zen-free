// Egress pool for the zen provider.
//
// The free tier's quota is keyed per source IP, so a plain connection from a
// shared or already-used address is refused with a quota 429. Requests have to
// ride a *rotating* egress: a proxy that hands out a fresh source address often
// enough to dodge used buckets. Route64 is the tested option — one HTTP proxy
// in front of a WireGuard tunnel whose bound source address changes per
// connection (fresh IPv6 inside a delegated /56) — but any rotating HTTP proxy
// works.
//
// Configuration (environment, set by the extension or the user):
//   PI_ZEN_PROXY      one proxy URL, e.g. http://127.0.0.1:50210
//   PI_ZEN_PROXIES    comma-separated proxy URLs (tried in order)
//   PI_ZEN_R64_HTTP   r64 http-adapter port to auto-detect (default 50210)
//   PI_ZEN_R64_START  optional script to bring the r64 lane up when it is down
//
// Without configuration we still probe the r64 convention port, then fall back
// to a direct connection (which usually 429s on a shared IP, so warn).

import net from "node:net"
import { existsSync } from "node:fs"
import { spawn } from "node:child_process"

const DEFAULT_R64_HTTP = 50210

/** True for a value that looks like an http(s) proxy URL. */
export function isProxyUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value)
}

export function portOpen(port, host = "127.0.0.1", timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host })
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once("connect", () => done(true))
    sock.once("error", () => done(false))
  })
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true, ...opts })
      child.on("error", () => resolve(false))
      child.on("exit", (code) => resolve(code === 0))
      child.unref()
    } catch {
      resolve(false)
    }
  })
}

function r64Port() {
  return Number(process.env.PI_ZEN_R64_HTTP || DEFAULT_R64_HTTP)
}

/** Whether the r64 http-adapter is answering on its convention port. */
export async function r64Up() {
  return portOpen(r64Port())
}

function r64Proxy() {
  return `http://127.0.0.1:${r64Port()}`
}

/** Explicitly configured proxies, in order, de-duplicated. */
export function configuredProxies() {
  const out = []
  const single = (process.env.PI_ZEN_PROXY || "").trim()
  if (single) out.push(single)
  for (const part of (process.env.PI_ZEN_PROXIES || "").split(",")) {
    const p = part.trim()
    if (p) out.push(p)
  }
  return out.filter(isProxyUrl).filter((p, i, arr) => arr.indexOf(p) === i)
}

// Proxy endpoints in preference order. Explicit config wins and is trusted
// as-is (the caller may start lanes lazily). Otherwise auto-detect the r64
// convention port. An empty list means "connect directly".
export async function liveProxies() {
  const configured = configuredProxies()
  if (configured.length) return configured
  if (await r64Up()) return [r64Proxy()]
  return []
}

/** Optionally bring the r64 lane up via PI_ZEN_R64_START when it is down. */
export async function ensureRoute64({ timeoutMs = 45000 } = {}) {
  if (await r64Up()) return true
  const script = process.env.PI_ZEN_R64_START
  if (!script || !existsSync(script)) return false
  await run("bash", [script])
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await portOpen(r64Port())) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/** Resolve the pool, bringing r64 up first if a start script is configured. */
export async function ensurePool(options = {}) {
  const r64 = await ensureRoute64(options)
  return { r64, proxies: await liveProxies() }
}
