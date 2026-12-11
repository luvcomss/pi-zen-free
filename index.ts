/**
 * pi-zen — the OpenCode Zen free tier as a native Pi provider.
 *
 * Zen's free tier gates on the TLS fingerprint: Node/undici get a quota 429 for
 * a byte-identical request that Bun gets a 200 for. Pi runs on Node, so it
 * cannot call Zen directly. This extension supervises a small Bun shim
 * (`src/shim.js`) that owns the HTTPS leg, shapes each request into the accepted
 * agent form, and rides a rotating egress lane. Pi talks plain OpenAI
 * chat-completions to the shim on localhost.
 *
 *   Pi (Node) → http://127.0.0.1:8892/v1 (Bun shim) → opencode.ai via your lane
 *
 * The rotating lane is BYO: set PI_ZEN_PROXY to a rotating proxy (Route64 via
 * its http adapter is the tested one). See README.md.
 *
 * The shim is started on extension load and stopped on shutdown; a dead shim is
 * revived by the next request or model refresh.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Locate our own package so the shim is found wherever Pi installed it
// (npm, git, ~/.pi/agent/extensions, or a local checkout).
const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM_DIR = process.env.PI_ZEN_DIR || HERE;
const SHIM_ENTRY = join(SHIM_DIR, "src", "shim.js");
const PORT = Number(process.env.PI_ZEN_PORT || 8892);
const BASE_URL = `http://127.0.0.1:${PORT}/v1`;

// Bun is required: the whole point of the shim is Bun's TLS fingerprint.
// Resolution order: explicit override, Bun's default install dir (derived from
// the home directory, no absolute literal), then PATH.
function findBun(): string | undefined {
  if (process.env.PI_ZEN_BUN) return existsSync(process.env.PI_ZEN_BUN) ? process.env.PI_ZEN_BUN : undefined;
  const bunDir = join(homedir(), ".bun", "bin", "bun");
  if (existsSync(bunDir)) return bunDir;
  const exe = process.platform === "win32" ? "bun.exe" : "bun";
  for (const dir of (process.env.PATH || "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    const c = join(dir, exe);
    if (existsSync(c)) return c;
  }
  return undefined;
}

const BUN = findBun();

// Seed catalog: Zen's free chat models. refreshModels() replaces this with the
// live list (free chat models only) once the shim is reachable.
interface SeedModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  vision: boolean;
}

const SEED: SeedModel[] = [
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free", contextWindow: 200000, maxTokens: 32000, reasoning: true, vision: true },
  { id: "mimo-v2.6-flash-free", name: "MiMo V2.6 Flash Free", contextWindow: 200000, maxTokens: 32000, reasoning: true, vision: true },
  { id: "nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL Free", contextWindow: 1048576, maxTokens: 131072, reasoning: true, vision: true },
  { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free", contextWindow: 262144, maxTokens: 262144, reasoning: true, vision: false },
  { id: "hy4-flash-free", name: "Hy4 Flash Free", contextWindow: 1048576, maxTokens: 65536, reasoning: true, vision: true },
  { id: "seaglass-alpha-free", name: "Seaglass Alpha Free", contextWindow: 1048576, maxTokens: 131072, reasoning: true, vision: false },
  { id: "subq-savant-1.4-free", name: "SubQ Savant 1.4 Free", contextWindow: 4194304, maxTokens: 131072, reasoning: true, vision: true },
  { id: "muse-ember-1.1-free", name: "Muse Ember 1.1 Free", contextWindow: 1048576, maxTokens: 270000, reasoning: true, vision: true },
  { id: "flint-v1.1-free", name: "Flint 1.1 Free", contextWindow: 262144, maxTokens: 262144, reasoning: true, vision: false },
  { id: "iceman-free", name: "Iceman Free", contextWindow: 262144, maxTokens: 131072, reasoning: true, vision: false },
  { id: "big-pickle", name: "Big Pickle", contextWindow: 200000, maxTokens: 32000, reasoning: true, vision: false },
];

const THINKING_LEVELS = {
  off: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const;

function toProviderModel(m: SeedModel) {
  return {
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    input: (m.vision ? ["text", "image"] : ["text"]) as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    // Zen speaks chat-completions and uses `reasoning_content`; keep system role
    // (not developer) and forward the reasoning-effort ladder.
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
    thinkingLevelMap: { ...THINKING_LEVELS },
  };
}

function inferFromId(id: string): SeedModel {
  const vision = /vl|omni|vision|super-vl/i.test(id) || /-free$/.test(id);
  return {
    id,
    name: id
      .replace(/-free$/, " Free")
      .replace(/(^|-)([a-z])/g, (_, p, c) => `${p ? " " : ""}${c.toUpperCase()}`),
    contextWindow: 200000,
    maxTokens: 32000,
    reasoning: true,
    vision,
  };
}

async function fetchCatalog(signal?: AbortSignal): Promise<SeedModel[]> {
  const res = await fetch(`${BASE_URL}/models`, { signal: signal ?? AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`/models ${res.status}`);
  const body = (await res.json()) as { data?: { id: string }[] };
  const ids = (body.data ?? []).map((m) => m.id).filter(Boolean);
  // Offer only the free chat models; the catalog also lists paid/image/decision
  // models the free tier will not serve.
  const free = ids.filter((id) => /-free$/.test(id) || id === "big-pickle");
  const byId = new Map(SEED.map((m) => [m.id, m]));
  const out = free.map((id) => byId.get(id) ?? inferFromId(id));
  return out.length ? out : SEED;
}

// The shim is a shared singleton daemon, not a per-process child: Pi can load
// an extension in more than one context and each would spawn its own shim,
// racing for the port. Instead we run one detached shim and reuse it across Pi
// sessions; it survives Pi restarts and is stopped explicitly with `/zen stop`
// (or `PI_ZEN_KEEP=0` to stop it on session end).
const PID_FILE = join(join(homedir(), ".cache"), "pi-zen", "shim.pid");

function readPid(): number | undefined {
  try {
    const n = Number(readFileSync(PID_FILE, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function clearPid(): void {
  try {
    rmSync(PID_FILE, { force: true });
  } catch {}
}

// Atomic spawn lock (mkdir is atomic). Pi loads extensions in several contexts;
// without it they all spawn a shim at once and race for the port.
const LOCK_FILE = join(dirname(PID_FILE), "spawn.lock");

async function withSpawnLock<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 120; i++) {
    try {
      mkdirSync(LOCK_FILE);
      try {
        return await fn();
      } finally {
        try {
          rmSync(LOCK_FILE, { recursive: true, force: true });
        } catch {}
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      // Someone else is spawning; wait for the port to come up.
      if (await healthy()) return (undefined as T);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return (undefined as T);
}

async function healthy(): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function startShim(): Promise<boolean> {
  if (await healthy()) return true;
  if (!BUN) {
    console.error("[pi-zen] bun not found; install Bun or set PI_ZEN_BUN to its path");
    return false;
  }
  if (!existsSync(SHIM_ENTRY)) {
    console.error(`[pi-zen] shim entry missing at ${SHIM_ENTRY}`);
    return false;
  }
  // A stale pid (previous crash) must not block a fresh start.
  const stalePid = readPid();
  if (stalePid && !pidAlive(stalePid)) clearPid();
  return withSpawnLock(async () => {
    // Re-check under the lock: another context may have just started it.
    if (await healthy()) return true;
    const child: ChildProcess = spawn(BUN, [SHIM_ENTRY], {
      cwd: SHIM_DIR,
      env: {
        ...process.env,
        PI_ZEN_PORT: String(PORT),
        PI_ZEN_CWD: process.cwd(),
        PI_ZEN_PID_FILE: PID_FILE,
      },
      stdio: ["ignore", "ignore", "inherit"],
      detached: true,
    });
    // Don't keep the Pi process alive just to babysit the shim.
    child.unref();
    for (let i = 0; i < 60; i++) {
      if (await healthy()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  });
}

function stopShim(): void {
  const pid = readPid();
  if (pid && pidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  clearPid();
}

export default async function (pi: ExtensionAPI) {
  let catalog = SEED;
  try {
    if (await startShim()) catalog = await fetchCatalog(AbortSignal.timeout(8000));
  } catch {
    // Offline start: keep the seed list; refreshModels fills it in later.
  }

  pi.registerProvider("zen", {
    name: "OpenCode Zen (free)",
    baseUrl: BASE_URL,
    apiKey: "public",
    api: "openai-completions",
    models: catalog.map(toProviderModel),
    refreshModels: async () => {
      await startShim();
      const fresh = await fetchCatalog(AbortSignal.timeout(8000));
      return fresh.map(toProviderModel);
    },
  });

  // By default the shim outlives Pi so the next session reuses it instantly.
  // Set PI_ZEN_KEEP=0 to stop it when this session ends.
  if (process.env.PI_ZEN_KEEP === "0") {
    pi.on("session_shutdown", stopShim);
    process.once("exit", stopShim);
  }

  pi.registerCommand("zen", {
    description: "pi-zen: manage the Bun shim (status | restart | stop | models)",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (sub === "restart") {
        stopShim();
        const ok = await startShim();
        ctx.ui.notify(ok ? `pi-zen shim restarted on :${PORT}` : "pi-zen shim failed to start", ok ? "info" : "error");
        return;
      }
      if (sub === "stop") {
        stopShim();
        ctx.ui.notify("pi-zen shim stopped", "info");
        return;
      }
      if (sub === "models") {
        await startShim();
        try {
          const list = await fetchCatalog(AbortSignal.timeout(8000));
          ctx.ui.notify(`pi-zen free models: ${list.map((m) => m.id).join(", ")}`, "info");
        } catch (err) {
          ctx.ui.notify(`pi-zen catalog failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return;
      }
      const up = await healthy();
      const lane = process.env.PI_ZEN_PROXY || process.env.PI_ZEN_PROXIES || "r64 auto-detect";
      ctx.ui.notify(
        `pi-zen shim ${up ? "up" : "down"} on :${PORT} · lane ${lane}` + (BUN ? ` · bun ${BUN}` : " · bun missing"),
        up ? "info" : "warning",
      );
    },
  });
}
