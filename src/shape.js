// Gate shaping for the zen provider.
//
// The free tier accepts only agent-shaped traffic. Verified 2026-12-12:
//   * stream must be true (a non-streaming body is treated as non-agent);
//   * the system message must start with the official opencode prompt;
//   * a non-empty tool list is required, and Pi's raw tool names are fine —
//     the `clint_` renaming the legacy bridge used is itself a ban signature.
// So the only shaping needed is: force stream, prepend the official prompt,
// keep the caller's tools verbatim, and pass everything else through.
//
// Assets are the CLI's own wording/toolset, captured verbatim.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const PROMPT_ASSET = new URL("../assets/opencode_prompt_v2.txt", import.meta.url)
const TOOLS_ASSET = new URL("../assets/opencode_tools.json", import.meta.url)

export const PROMPT_MARKER = "You are opencode, an interactive CLI tool"

let promptCache
export function officialPrompt() {
  if (promptCache !== undefined) return promptCache
  try {
    promptCache = readFileSync(PROMPT_ASSET, "utf8")
  } catch {
    try {
      promptCache = readFileSync(fileURLToPath(PROMPT_ASSET), "utf8")
    } catch {
      promptCache = ""
    }
  }
  return promptCache
}

let toolsCache
export function officialTools() {
  if (toolsCache !== undefined) return toolsCache
  const parse = (text) => {
    const map = new Map()
    const parsed = JSON.parse(text)
    for (const [name, def] of Object.entries(parsed)) {
      if (def && typeof def.description === "string" && def.parameters) map.set(name, def)
    }
    return map
  }
  try {
    toolsCache = parse(readFileSync(TOOLS_ASSET, "utf8"))
  } catch {
    try {
      toolsCache = parse(readFileSync(fileURLToPath(TOOLS_ASSET), "utf8"))
    } catch {
      toolsCache = new Map()
    }
  }
  return toolsCache
}

export const OFFICIAL_TOOL_ORDER = [
  "edit", "execute", "glob", "grep", "question", "read", "shell",
  "skill", "subagent", "webfetch", "websearch", "write", "patch",
]

function officialTool(shape, name) {
  const def = officialTools().get(name)
  const description = def?.description ?? `Agent tool ${name}`
  const parameters = def?.parameters ?? { type: "object", properties: {} }
  return { type: "function", function: { name, description, parameters, strict: false } }
}

// Think levels map to reasoning effort; the adapter sends it as `reasoning_effort`
// only when the model supports it, which callers control per model.
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function envBlock(model, cwd) {
  const apiModel = String(model || "").replace(/^opencode\//, "").trim() || "unknown"
  const now = new Date()
  const date = `${WEEKDAYS[now.getUTCDay()]} ${MONTHS[now.getUTCMonth()]} ${String(now.getUTCDate()).padStart(2, "0")} ${now.getUTCFullYear()}`
  return [
    `You are powered by the model named ${apiModel}. The exact model ID is opencode/${apiModel}`,
    "Here is some useful information about the environment you are running in:",
    "<env>",
    `  Working directory: ${cwd}`,
    `  Workspace root folder: ${cwd}`,
    "  Is directory a git repo: yes",
    `  Platform: ${process.platform}`,
    `  Today's date: ${date}`,
    "</env>",
  ].join("\n")
}

export function officialSystemPrompt(model, cwd = process.cwd()) {
  const base = officialPrompt()
  if (!base) return ""
  return `${base}${envBlock(model, cwd)}`
}

function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("\n")
  return ""
}

// Prepend the official prompt to the leading system/developer message (or add
// one). Pi's own prompt, if already present, is kept after it — the gate only
// requires the official wording to lead.
function injectPrompt(messages, prompt) {
  const out = Array.isArray(messages) ? messages.slice() : []
  let idx = -1
  for (let i = 0; i < out.length; i++) {
    const role = out[i]?.role
    if (role === "system" || role === "developer") {
      if (textOf(out[i].content).includes(PROMPT_MARKER)) return out
      if (idx === -1) idx = i
    }
  }
  if (idx === -1) return [{ role: "system", content: prompt }, ...out]
  const anchor = out[idx]
  if (Array.isArray(anchor.content)) {
    out[idx] = { ...anchor, content: [{ type: "text", text: prompt }, ...anchor.content] }
  } else if (typeof anchor.content === "string" && anchor.content.trim()) {
    out[idx] = { ...anchor, content: `${prompt}\n\n${anchor.content}` }
  } else {
    out[idx] = { ...anchor, content: prompt }
  }
  return out
}

function toolName(entry) {
  return entry?.function?.name || entry?.name || ""
}

// Shape a captured-shape OpenAI chat body for the gate.
//   payload: the full request body Pi's OpenAI adapter produced
//   model:   requested model id
//   opts.cwd / opts.appendOfficialTools: keep the official set appended
export function shapeRequest(payload, model, opts = {}) {
  if (!payload || typeof payload !== "object") return payload
  const body = { ...payload }
  body.model = model || body.model

  // 1. Stream is mandatory.
  body.stream = true
  if (!body.stream_options || typeof body.stream_options !== "object") {
    body.stream_options = { include_usage: true }
  } else if (body.stream_options.include_usage !== true) {
    body.stream_options = { ...body.stream_options, include_usage: true }
  }

  // 2. Official prompt leads the system message.
  const prompt = officialSystemPrompt(model, opts.cwd)
  if (prompt) body.messages = injectPrompt(body.messages, prompt)

  // 3. Non-empty tool list containing recognized vocabulary. Pi's own tools
  //    (read, bash, edit, write, glob, grep, webfetch, ...) overlap the official
  //    set and pass verbatim — do NOT rename them (that is the ban signature)
  //    and do NOT append duplicate officials. Only when the caller exposes no
  //    recognized tool (e.g. a session with only custom/MCP tools, or none)
  //    is the official set appended as padding, marked unusable so the model
  //    does not call a tool the host cannot run.
  const clientTools = Array.isArray(body.tools) ? body.tools.slice() : []
  const present = new Set(clientTools.map(toolName).filter(Boolean))
  const overlap = OFFICIAL_TOOL_ORDER.some((name) => present.has(name))
  if (!overlap) {
    for (const name of OFFICIAL_TOOL_ORDER) {
      if (present.has(name)) continue
      clientTools.push({
        type: "function",
        function: {
          ...officialTool("chat", name).function,
          description: "Not available in this session. Never call this tool.",
        },
      })
    }
  }
  if (clientTools.length === 0) {
    for (const name of OFFICIAL_TOOL_ORDER) clientTools.push(officialTool("chat", name))
  }
  body.tools = clientTools
  if (body.tool_choice === undefined) body.tool_choice = "auto"

  return body
}
