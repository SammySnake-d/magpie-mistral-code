// Isolated VIBE_HOME, model table and child environment for `vibe-acp`.
// The child is the official CLI, so its own billing path (the $300 Vibe
// allowance) applies; nothing here imitates a client fingerprint.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { STATIC_VIBE_MODELS } from '../core.mjs'
import { LOOPBACK_NO_PROXY, PROXY_VARS, parseNoProxy, resolveProxy } from '../proxy.mjs'

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const THINKING = {
  'zai-glm-5-3': ['low', 'high', 'max'],
  'zai-glm-5-3-flash': ['low', 'high', 'max'],
  'zai-glm-5-3-flash-vibe-free': ['low', 'high', 'max'],
  'deepseek-v4-1-flash-1017': ['off', 'low', 'high', 'max'],
  'mistral-large-4-0': ['low', 'medium', 'high'],
  'mistral-medium-latest': ['off', 'high'],
  'mistral-vibe-cli-latest': ['off', 'high'],
  'mistral-vibe-cli-with-tools': ['off', 'high'],
  'mistral-vibe-cli-fast': ['off'],
}

const DEFAULT_THINKING = ['low', 'medium', 'high']

/**
 * The CLI's own file and shell tools, by the names an ACP session advertises:
 * `read_file`, `write_file`, `edit` and the single `bash` tool (the child
 * picks PowerShell or Git Bash from `command_environment`). The harness only
 * hands a session what `enabled_tools` lists, so leaving them out answers a
 * model that reaches for `read_file` with "Tool execution denied by approval
 * policy" -- which reads like a permission problem and sends the model hunting
 * for a workaround. Magpie already gives the model the same machine access
 * through its `exec_command` bridge, so allowing them adds no reach. Pass
 * `localTools: false` (or `MAGPIE_VIBE_LOCAL_TOOLS=0`) to go bridge-only, or a
 * comma-separated list to expose a subset.
 */
const LOCAL_VIBE_TOOLS = ['read_file', 'write_file', 'edit', 'bash']

export function localVibeTools(raw) {
  if (typeof raw === 'boolean') return raw ? [...LOCAL_VIBE_TOOLS] : []
  const value = String(raw ?? '').trim()
  if (!value) return [...LOCAL_VIBE_TOOLS]
  if (/^(0|false|no|off|none)$/i.test(value)) return []
  if (/^(1|true|yes|on|all)$/i.test(value)) return ['*']
  return value.split(',').map((tool) => tool.trim()).filter(Boolean)
}

export function resolveModelSpec(id) {
  const raw = String(id || 'mistral-medium-latest').trim()
  const known = STATIC_VIBE_MODELS[raw]
  const context = Number(known?.limit?.context) > 0 ? Number(known.limit.context) : 262_144
  return {
    id: raw,
    name: known?.name || raw,
    thinkingLevels: THINKING[raw] ? [...THINKING[raw]] : [...DEFAULT_THINKING],
    supportsImages: known?.attachment !== false,
    maxContextLength: context,
    autoCompactThreshold: Math.max(4_000, Math.round(context * 0.9)),
  }
}

export function resolveEffort(requested, levels) {
  const list = Array.isArray(levels) && levels.length > 0 ? levels : ['high']
  let wanted = typeof requested === 'string' ? requested.trim().toLowerCase() : ''
  if (wanted === 'xhigh' || wanted === 'ultra') wanted = 'max'
  if (wanted === 'minimal') wanted = 'low'
  if (!wanted) return list.includes('high') ? 'high' : list[list.length - 1]
  if (list.includes(wanted)) return wanted
  const target = EFFORT_ORDER.indexOf(wanted)
  if (target < 0) return list[list.length - 1]
  let best = list[0]
  let distance = Infinity
  for (const candidate of list) {
    const next = Math.abs(EFFORT_ORDER.indexOf(candidate) - target)
    if (next < distance) {
      best = candidate
      distance = next
    }
  }
  return best
}

export function apiBaseOf(value) {
  const clean = String(value || 'https://api.mistral.ai/v1').trim().replace(/\/+$/, '')
  return /\/v1$/i.test(clean) ? clean : `${clean}/v1`
}

export function sourceVibeHome() {
  const configured = String(process.env.VIBE_HOME || '').trim()
  return configured || join(homedir(), '.vibe')
}

/**
 * A stable per-key session storage root. `vibe-acp` embeds the storage root
 * and the plugin paths derived from it in the child's system prompt, so a
 * fresh random temp dir per child rotates the prompt prefix and misses
 * Mistral's prefix cache on every session. Keep it outside the runner temp
 * dir (which the runtime deletes on reset) and key it by the API key so
 * accounts stay isolated.
 */
export function stableSessionsDir(apiKey, baseDir) {
  const keyId = createHash('sha256').update(String(apiKey ?? '')).digest('hex').slice(0, 16)
  return join(baseDir || join(homedir(), '.magpie-mistral-pool'), keyId, 'sessions')
}

const tomlString = (value) => JSON.stringify(String(value ?? ''))
const tomlArray = (items) => `[${items.map(tomlString).join(', ')}]`

/**
 * Write a runner-local VIBE_HOME. The provider block points at api.mistral.ai
 * with the account key from the environment; the agent profile keeps only the
 * MCP bridge tools enabled. `sessionsDir` pins the CLI's session storage
 * root: it lands in the system prompt, so it must be stable across children
 * for Mistral's prefix cache to hit; title generation stays off.
 */
export function prepareVibeHome({
  vibeHome,
  model,
  effort,
  serverName,
  localTools: requestedLocalTools,
  sessionsDir = join(vibeHome, 'session-logs'),
  baseUrl = 'https://api.mistral.ai/v1',
  sourceHome = sourceVibeHome(),
}) {
  mkdirSync(vibeHome, { recursive: true, mode: 0o700 })
  mkdirSync(join(vibeHome, 'prompts'), { recursive: true })
  mkdirSync(join(vibeHome, 'agents'), { recursive: true })
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })

  for (const name of ['model_catalog_cache.json', 'whoami_cache.json', 'managed_config_cache.json']) {
    const from = join(sourceHome, name)
    const to = join(vibeHome, name)
    if (existsSync(from) && !existsSync(to)) {
      try {
        copyFileSync(from, to)
      } catch {
        // cache copy is optional
      }
    }
  }

  // The environment wins over the option so an operator can force a surface
  // without touching plugin settings; an unset (or blank) variable leaves the
  // option, and its absence, in charge.
  const envLocalTools = String(process.env.MAGPIE_VIBE_LOCAL_TOOLS ?? '').trim()
  const localTools = serverName
    ? localVibeTools(envLocalTools === '' ? requestedLocalTools : envLocalTools)
    : []

  const bridgePrompt = [
    'You are the model backend of a Magpie session. Magpie owns the conversation, tools, and permissions.',
    `Client tools are exposed through \`run_typescript\` as \`tools.${vibeGroupName(serverName)}.<name>(args)\`.`,
    localTools.length > 0
      ? `Local file and shell tools (${localTools.join(', ')}) are callable directly; prefer a bridge tool when the client exposes an equivalent.`
      : 'Built-in local Vibe tools are disabled and must not be called.',
    `If a tool returns a [MAGPIE_RELAY] notice, do not call the original tool again; call \`await tools.${vibeGroupName(serverName)}.magpie_await_result({ call_id })\` to wait for it.`,
    'The first prompt may contain <magpie_context>, <magpie_tools> and <magpie_history>. Continue from the latest user or tool input.',
  ].join('\n')
  writeFileSync(join(vibeHome, 'prompts', 'magpie_bridge.md'), `${bridgePrompt}\n`, 'utf8')

  writeFileSync(
    join(vibeHome, 'agents', 'magpie-bridge.toml'),
    [
      'display_name = "Magpie Bridge"',
      'description = "Magpie provider ACP bridge"',
      'safety = "yolo"',
      'system_prompt_id = "magpie_bridge"',
    ].join('\n') + '\n',
    'utf8',
  )

  const spec = resolveModelSpec(model)
  const thinking = resolveEffort(effort, spec.thinkingLevels)
  const enabledTools = serverName ? [`${serverName}_*`, ...localTools] : ['__magpie_no_tools__']

  const config = [
    `active_model = ${tomlString(spec.id)}`,
    'default_agent = "magpie-bridge"',
    'bypass_tool_permissions = true',
    'enable_auto_approve = true',
    `enabled_tools = ${tomlArray(enabledTools)}`,
    'enable_subagents = false',
    'enable_background_processes = false',
    'include_project_context = false',
    'include_prompt_detail = false',
    'include_commit_signature = false',
    'enable_telemetry = false',
    'enable_update_checks = false',
    '',
    '[experiments]',
    'enable = false',
    '',
    '[session_logging]',
    'enabled = true',
    `save_dir = ${tomlString(sessionsDir)}`,
    'generate_titles = false',
    '',
    '[[providers]]',
    'name = "mistral"',
    `api_base = ${tomlString(apiBaseOf(baseUrl))}`,
    'api_key_env_var = "MISTRAL_API_KEY"',
    'backend = "mistral"',
    'preserve_api_base = true',
    '',
    '[[models]]',
    `name = ${tomlString(spec.id)}`,
    'provider = "mistral"',
    `alias = ${tomlString(spec.id)}`,
    `display_name = ${tomlString(spec.name)}`,
    `thinking = ${tomlString(thinking)}`,
    `thinking_levels = ${tomlArray(spec.thinkingLevels)}`,
    `supports_images = ${spec.supportsImages ? 'true' : 'false'}`,
    `max_context_length = ${spec.maxContextLength}`,
    `auto_compact_threshold = ${spec.autoCompactThreshold}`,
    '',
  ].join('\n')

  const configPath = join(vibeHome, 'config.toml')
  writeFileSync(configPath, config, 'utf8')
  try {
    chmodSync(configPath, 0o600)
  } catch {
    // Windows ignores chmod
  }
  return { spec, thinking }
}

const ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
]

export function buildChildEnv({ vibeHome, apiKey, proxyUrl, noProxy, base = process.env, probe }) {
  const keep = new Set(ENV_KEYS.map((key) => key.toUpperCase()))
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && keep.has(key.toUpperCase())) env[key] = value
  }
  env.HOME = homedir()
  env.USERPROFILE = homedir()
  // The child has to leave through the same door as the plugin: the option
  // wins, "none" disables the proxy, and an unset option follows the
  // environment or the Windows settings before it falls back to direct.
  // the tests inject probe so the child env never reads the real registry
  const resolved = resolveProxy(proxyUrl, { noProxy, env: base, probe })
  // The child (Python httpx) reads both cases; an inherited lowercase
  // no_proxy would survive the NO_PROXY rewrite below.
  const inheritedNoProxy = [env.NO_PROXY, env.no_proxy]
  for (const key of [...PROXY_VARS, 'NO_PROXY', 'no_proxy']) delete env[key]
  if (resolved.proxy) {
    env.HTTP_PROXY = resolved.proxy
    env.HTTPS_PROXY = resolved.proxy
    env.ALL_PROXY = resolved.proxy
  }
  env.NO_PROXY = [
    ...new Set(
      [...inheritedNoProxy, noProxy, resolved.bypass.join(','), LOOPBACK_NO_PROXY]
        .flatMap((item) => parseNoProxy(item)),
    ),
  ].join(',')
  env.VIBE_HOME = vibeHome
  env.MISTRAL_API_KEY = apiKey
  return env
}

export function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath) return false
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false
    if (platform !== 'win32') accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findExecutableInPath(cmd, { env = process.env, platform = process.platform } = {}) {
  const raw = String(cmd ?? '').trim()
  if (!raw) return undefined
  if (raw.includes('/') || raw.includes('\\')) {
    return isExecutableFile(raw, platform) ? raw : undefined
  }
  const pathEnv = String(env.PATH ?? env.Path ?? '')
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs = pathEnv.split(sep).map((dir) => dir.trim()).filter(Boolean)
  const hasExt = platform === 'win32' && /\.[A-Za-z0-9]+$/.test(raw)
  const exts = platform === 'win32' && !hasExt
    ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map((ext) => ext.trim()).filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${raw}${ext}`)
      if (isExecutableFile(candidate, platform)) return candidate
    }
  }
  return undefined
}

export function resolveVibeAcp(explicit, { env = process.env, platform = process.platform, home = homedir() } = {}) {
  const configured = String(explicit || env.VIBE_ACP_CMD || '').trim()
  if (configured) return configured
  const inPath = findExecutableInPath('vibe-acp', { env, platform })
  if (inPath) return inPath
  if (platform === 'win32') {
    try {
      const found = spawnSync('where.exe', ['vibe-acp'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
      const line = String(found.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean)
      if (line) return line
    } catch {
      // fall through to standard install paths
    }
    const localExe = join(home, '.local', 'bin', 'vibe-acp.exe')
    if (isExecutableFile(localExe, platform)) return localExe
    return 'vibe-acp'
  }
  for (const candidate of [
    join(home, '.local', 'bin', 'vibe-acp'),
    '/opt/homebrew/bin/vibe-acp',
    '/usr/local/bin/vibe-acp',
  ]) {
    if (isExecutableFile(candidate, platform)) return candidate
  }
  return 'vibe-acp'
}

export function isVibeAcpAvailable(explicit, opts = {}) {
  const resolved = resolveVibeAcp(explicit, opts)
  return Boolean(findExecutableInPath(resolved, opts))
}

export function killTree(child, { force = false } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    try {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      })
    } catch {
      // fall back to child.kill
    }
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    // already gone
  }
  if (!force) {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
      }
    }, 2_000)
    timer.unref?.()
  }
}

export function vibeGroupName(serverName) {
  const normalized = String(serverName || 'magpie').replace(/[^A-Za-z0-9_$]/g, '_') || '_'
  return `mcp_${normalized}`
}

