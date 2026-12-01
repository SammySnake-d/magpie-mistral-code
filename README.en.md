# magpie-mistral-code

[![CI](https://github.com/SammySnake-d/magpie-mistral-code/actions/workflows/ci.yml/badge.svg)](https://github.com/SammySnake-d/magpie-mistral-code/actions/workflows/ci.yml)

**[中文 → README.md](README.md)**

Put a **Mistral account's Vibe allowance ($300 Plan + $30 API Credits)** behind [magpie](https://github.com/yetone/magpie). Rebased onto [zhuangzm/magpie-mistral-pool](https://github.com/zhuangzm/magpie-mistral-pool), with OAuth 429 resilience from `magpie-mistral-code` and **`engine: "auto"`** enabled by default: uses the official `vibe-acp` path (**$300 Monthly Vibe**) first and falls back automatically to honest direct Chat Completions (**$30 Platform API credits**) when Plan quota is exhausted or `vibe-acp` is unavailable.

> Unofficial plugin, not affiliated with Mistral AI. Direct chat completions do not spoof a client fingerprint or User-Agent; only browser OAuth sign-in and `console.mistral.ai` `whoami` send the official CLI User-Agent with keep-alive disabled to avoid Cloudflare/Mistral 429 rate limits.

## The three engines

| Engine | Who sends the request | Which pool it bills |
| --- | --- | --- |
| `auto` (default) | Official `vibe-acp` first; automatically falls back to direct on 402, missing CLI, or API keys | Automatically uses both the **$300 Monthly Vibe** pool and the **$30 Platform API credits** pool |
| `acp` | Always uses the official `vibe-acp` child (ACP plus a loopback MCP bridge) | Always bills the **$300 Monthly Vibe allowance** |
| `direct` | Always uses plain OpenAI Chat Completions | Bills the **$30 Platform API allowance** |

All three modes expose the same Vibe-surface model list and show both pools on the usage card.

Provider id: `mistral-vibe`, independent of Magpie's built-in `mistral` API-key provider.

The panel names entries by engine: **Mistral Vibe (Auto)** for `auto`, **Mistral Vibe (ACP · $300)** for `acp`, and **Mistral Vibe** / **Mistral Vibe (API)** for `direct`. `options.providerName` overrides any of them.

## How automatic dual-pool routing (`engine: "auto"`) works

1. **Plan first ($300 / ACP)**: when `vibe-acp` is available and the account is a Vibe/unknown key, requests run through the official `vibe-acp` bridge against the Monthly Vibe pool.
2. **Seamless fallback to Credits ($30 / Direct)**:
   - If `vibe-acp` returns **402** (Monthly Vibe exhausted), **the same request immediately falls back to direct** and enters a cooldown window (5 minutes by default) so subsequent requests skip ACP without failing.
   - If `vibe-acp` is not installed (or spawning fails with `ENOENT`), the account is an `API` key, or the request targets an API-surface model (`codestral` / `ministral` / `pixtral`), requests go directly.
   - Once `auth.usage()` sees `vibe_budget` has remaining quota again (e.g., after monthly reset), the cooldown clears and requests switch back to ACP.
3. **Never wastes API credits on transient errors**: fallback triggers ONLY on **402 quota exhaustion** or **`vibe-acp` unavailability**. Rate limits (**429**) and client cancellations (**499**) are returned as-is for Magpie's own retry handling.
4. **Automatic primary counting pool on the usage card**: in `auto` mode, `vibe_budget` leads while it has quota (or PAYG is enabled), and flips to `api_budget` when `vibe_budget` reaches 100% and `api_budget` still has remaining credits.

You can still load separate entries side by side if you prefer explicit separation:

```jsonc
[
  { "spec": "github:SammySnake-d/magpie-mistral-code",
    "options": { "engine": "acp" } },
  { "spec": "github:SammySnake-d/magpie-mistral-code",
    "options": { "engine": "direct", "providerId": "mistral-vibe-api" } }
]
```

Reload the plugin host (or restart Magpie) after changing `engine` / `providerId`; a running UI can keep the old provider object cached.

## Install

```sh
# 1) GitHub
magpie plugin add github:SammySnake-d/magpie-mistral-code

# 2) local folder (when editing the code)
magpie plugin add <path-to-this-repo>
```

Then sign in:

```sh
magpie plugin login mistral-vibe
```

## Engine: acp / auto (official CLI, $300 Vibe pool)

Needs the official CLI on the machine that runs the Magpie plugin host (if missing, `auto` falls back to `direct` automatically):

```sh
uv tool install --python 3.14 mistral-vibe
vibe-acp --version
```

The plugin discovers `vibe-acp` from `PATH` as well as `~/.local/bin/vibe-acp`, `/opt/homebrew/bin/vibe-acp`, and `/usr/local/bin/vibe-acp` (so GUI-launched Magpie on macOS finds `uv tool` installs even without shell `PATH`).

How the bridge works:

- One `vibe-acp` child per conversation, each with an isolated temporary `VIBE_HOME` and its own `config.toml`. The session storage root is pinned per API key (default `~/.magpie-mistral-pool/<keyId>/sessions`, see the next bullet).
- Prefix cache ([#1](https://github.com/zhuangzm/magpie-mistral-pool/issues/1)): `vibe-acp` embeds the plugin paths derived from the session storage root in the system prompt, so a random root rotates the prefix hash and misses Mistral's prompt cache on every new child. The plugin pins `save_dir` by key hash and derives the bridge's MCP server name the same way, keeping both identical across children; set `options.sessionsDir` to use your own location — it acts as a base directory and the actual root is derived per key as `<base>/<keyId>/sessions`, so multiple accounts never share it (changing it rotates the prefix once, as expected).
- Magpie's tools are exposed through a loopback Streamable-HTTP MCP server. Tool calls return to Magpie as normal OpenAI `tool_calls`; the next `role: tool` message is fed back into the same ACP session.
- Local file and shell tools (`read_file`, `write_file`, `edit`, `bash`) are allowed by default: the same machine access the `exec_command` bridge already gives the model, next to the bridge's `run_typescript`, `search_tool_functions` and the session's own MCP tools. Set `options.localTools` to `false` (or `MAGPIE_VIBE_LOCAL_TOOLS=0`) for a bridge-only surface, or pass a comma-separated list to allow a subset.
- If a tool takes longer than `relayAfterMs`, the bridge answers with a `[MAGPIE_RELAY]` notice and exposes `magpie_await_result`, so the model waits instead of re-running the tool.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `engine` | `auto` | `auto` (ACP first, auto-fallback to direct) / `acp` / `direct` |
| `providerId` | `mistral-vibe` | provider id; use it to tell two entries apart |
| `providerName` | derived from engine | name shown in the panel |
| `acpFallbackCooldownMs` | `300000` | cooldown in ms before retrying ACP after 402 or unavailable in `auto` mode |
| `proxyUrl` | empty (auto-detect) | outbound proxy: URL / `system` / `none`; also handed to the ACP child |
| `noProxy` | empty (reads `NO_PROXY`) | extra direct-connect exceptions, comma separated, `*` / `.domain` / CIDR supported |
| `vibeAcpPath` | `PATH` + `~/.local/bin` | pin `vibe-acp` explicitly |
| `vibeAcpArgs` | `[]` | test-only wrapper args, used with `vibeAcpPath` |
| `maxSessions` | 4 | concurrent ACP sessions per bridge |
| `maxBridges` | 4 | per-key bridge instances; idle ones are reclaimed LRU |
| `relayAfterMs` | 45000 | when a tool call turns into a relay notice |
| `sessionTtlMs` | 600000 | idle session expiry |
| `sessionsDir` | derived from the key hash | ACP session storage base directory; the actual root is derived per key as `<base>/<keyId>/sessions` (default `~/.magpie-mistral-pool/<keyId>/sessions`); it determines the plugin paths inside the system prompt, so keep it stable |
| `firstOutputMs` | 720000 | first-byte budget |
| `idleMs` | 300000 | idle budget between stream chunks |
| `includeApiSurface` | `false` | also expose `codestral` / `ministral` / `pixtral` |
| `localTools` | all allowed | Vibe built-in tools the child may call directly: `false` keeps the bridge only, `true` / `all` allows everything, or a comma-separated list of names |

Environment: `VIBE_ACP_CMD` overrides the `vibe-acp` command; `MISTRAL_VIBE_UA` overrides the User-Agent used during OAuth sign-in and `whoami` (default `mistral-client-python/Mistral-Vibe/3.1.3`); `MISTRAL_VIBE_POLL_MS` overrides the sign-in poll interval; `MISTRAL_VIBE_API_BASE` / `MISTRAL_VIBE_CONSOLE_API` override API/Console bases; `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` take part in the proxy lookup described under *Proxy*; `MAGPIE_VIBE_LOCAL_TOOLS` overrides `options.localTools` (all allowed by default, `0` keeps the bridge only).

## Sign in & OAuth 429 resilience

- **Browser (PKCE)** — same flow as the official CLI: `POST console.mistral.ai/api/vibe/sign-in`, open the returned page, poll, then exchange the token for an API key. The key is stored by Magpie's auth store.
- **Vibe API key** — paste a key created in the console under *Code > Vibe Code CLI*.
- **OAuth 429 fixes (from `magpie-mistral-code` v0.2.1–v0.2.2)**:
  - Sends the official Vibe CLI `User-Agent` (`mistral-client-python/Mistral-Vibe/3.1.3`) on `/api/vibe/sign-in`, `/poll`, `/exchange`, and `console.mistral.ai/api/vibe/whoami` so host defaults (`Bun/*`, `undici`) do not trigger 429s.
  - Forces `connection: close` and `keepalive: false` on sign-in and `whoami` requests.
  - Retries `poll` and `exchange` 429s with `Retry-After` / bounded exponential backoff (capped at 30s, max 6 attempts) and logs `cf-ray` diagnostics; fails fast with a clear prompt if `startSignIn` receives 429.
  - Direct `/v1/chat/completions` stays honest and never injects a User-Agent unless `options.userAgent` is set.

The whoami read is rooted at the console origin: a trailing `/v1` (or `/api/v1`) is stripped before `/api/vibe/whoami` is appended, so the plugin never requests `/v1/api/vibe/whoami`.

## Billing, and the two pools

`GET /billing/subscription` and `GET /billing/budget` are read with the account's bearer key. `vibe_budget` is shown as **Monthly Vibe**, `api_budget` as **Platform API credits**; the pool the key actually bills to counts, the other is marked `aside`.

- From **2026-12-01**, direct API calls made by non-Mistral products count against the **$30 API allowance**, not the **$300 Vibe allowance**.
- The `acp` engine runs the official CLI, so it counts against the **$300 Monthly Vibe** allowance and keeps working when the `$30` pool is exhausted.
- The `direct` engine never pretends to be a Vibe client to reach the `$300` pool.
- `/billing/budget` can answer 403 for members without `see_org_inference_usage`. That degrades to showing the plan only; the usage card never breaks.

## Models

The account's live `GET /model-catalog?surface=vibe-code` wins; `GET /models` is the fallback, then the built-in Vibe-surface list. A Vibe (or unknown) key never sees `codestral`, `ministral` or `pixtral` (they route on the API surface); an API key sees them only with `options.includeApiSurface: true`.

## Transport

- First response byte: **720 s** (`options.firstOutputMs`), same for direct and ACP.
- Stream idle between chunks: **300 s** (`options.idleMs`), same for both engines.
- TCP keepalive when `undici` is installed; in Magpie's Bun host the plugin uses the host `fetch` instead, which applies the resolved proxy per request and owns the connection settings.
- No 60 s header timeout: it would cut a deep-thinking request off before its first byte.
- SSE is passed through chunk by chunk with backpressure; nothing buffers a whole completion.

## Proxy

Follows the system proxy by default — no port to type. Lookup order:

1. a URL in `options.proxyUrl` — an explicit setting always wins;
2. `"none"` (also `off` / `direct` / `disabled`) forces a direct connection;
3. `"system"` (also `auto` / `windows` / `default`) forces one system probe;
4. the environment: `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (either case);
5. the Windows WinINET proxy: `ProxyEnable` / `ProxyServer` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`, including `http=…;https=…` and the `ProxyOverride` exception list;
6. otherwise direct.

So a blank `proxyUrl` means "auto": change the Clash port, switch clients or enable TUN, and the plugin needs no edit.

```jsonc
{ "proxyUrl": "system" }                 // same as leaving it blank: env → system proxy → direct
{ "proxyUrl": "http://127.0.0.1:1080" }  // pin a port
{ "proxyUrl": "none" }                   // force direct
```

- Loopback (`127.*`, `::1`, `localhost`) is always direct, so the plugin's own smoke tests and local endpoints are unaffected.
- Only the static system setting is read; PAC scripts are never evaluated, and a system with only a PAC URL falls back to direct — which is what TUN mode wants anyway.
- All three exits share one result: the control plane (`whoami` / `billing`), the API sockets and the `vibe-acp` child. The child gets `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` from the plugin, and its `NO_PROXY` merges the options, `noProxy`, the system exceptions and loopback.
- On Node, proxying needs `undici` (an optional dependency) because the plugin builds a `ProxyAgent`. Under Magpie's Bun host the plugin never loads `undici` (that would bypass the host fetch); it passes the resolved proxy as Bun's per-request `proxy` option, so the host's proxy and CA settings still apply.
- The undici agent's `headersTimeout` / `bodyTimeout` are disabled on purpose: the 300 s defaults would fire before a late first byte and waste the 720 s budget. The plugin's own 720 s / 300 s watchdogs own both deadlines.

## Sticky sessions

`chat.headers` writes `x-affinity` and `x-session-id` from Magpie's session id, only for this provider. To keep one account for a whole session:

```sh
magpie group set <group> stays=session
```

Since v0.1.3, client cancels (499) and transient upstream errors (429, timeouts,
rate limits) no longer kill the ACP child: an abandoned turn only rolls back the
local cursor, and a retry resumes on the same warm session instead of
cold-starting and replaying the whole context.

Since v0.1.4, a context compaction rewrite at high context (90%+) no longer
cold-starts either: the bridge detects a rewrite whose fingerprint is unchanged
and only the history digests differ, then replays the rewritten full history
with an explanatory note into the same warm child — the process and the prefix
cache both stay hot. Replays above 1 MiB fail loudly with 413 REPLAY_OVERFLOW
instead of silently truncating the transcript.

Since v0.1.5, two remaining edges are closed: when the warm child itself runs
out of context (upstream CONTEXT_WINDOW / -31004), the bridge rebuilds a clean
child instead of retrying on a full session; and a single message that does not
fit the 1 MiB prompt budget on the incremental path is refused with 413
REPLAY_OVERFLOW too — the same policy as the replay path, no more silent
truncation.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| 402 in `direct` | the `$30` API pool is exhausted; switch to `engine: "acp"` (with `vibe-acp` installed) to bill the `$300` Vibe pool |
| 402 in `acp` | the `$300` Vibe pool is exhausted, or the child's account has no Vibe entitlement; the plugin returns the upstream error and does not retry or cool down on its own |
| `MAX_SESSIONS` | 4 concurrent ACP children is the default; lower `maxSessions`, or let idle sessions expire through `sessionTtlMs` |
| 403 on `/billing/budget` | expected without the org-usage permission; the card shows the plan only |
| 429 | Magpie's own retry semantics apply; the plugin invents no cooldown |
| 499 / session interruptions | the client canceled the call or hit its own timeout (most cancels arrive in <200ms per the gateway log; the upstream never sees a reason); since v0.1.3 the ACP child stays warm and retries resume on the same session |
| 413 REPLAY_OVERFLOW | the compacted history exceeds the 1 MiB replay budget, or a single message on the incremental path does not fit the 1 MiB prompt budget; compact/trim further on the client side and retry — the child and cache stay warm |
| Timeouts | raise `firstOutputMs` / `idleMs` and check the proxy is reachable; a timeout before any byte is `TRANSPORT_TIMEOUT_FIRST_OUTPUT`, a stalled stream `TRANSPORT_TIMEOUT_IDLE` |
| Proxy ignored | check the `proxy: <source> <url>` log line — only `option` / `environment` / `windows` (plus `system` for a forced probe) count as a hit; a PAC-only system proxy is not parsed and goes direct, so set `proxyUrl` when unsure. On Node, `undici` is still required |
| Stale quota card | GUI cache; reopen the settings page or restart the Magpie plugin host |

## Security and scope

- No User-Agent spoofing or client fingerprint emulation on direct chat completions; multi-key rotation stays in Magpie's own features. (Only OAuth browser sign-in and `console.mistral.ai/api/vibe/whoami` send the official Vibe CLI User-Agent with `connection: close` and `keepalive: false` to prevent 429s.)
- Outbound headers go through a whitelist, so unrelated host headers never leak upstream.
- Only `billing` and `whoami` are read; no quota is cached locally.
- Each ACP child's runtime `VIBE_HOME` is removed on exit (`taskkill /T` as the Windows fallback); the session storage root persists, keyed under `~/.magpie-mistral-pool/<keyId>/sessions` — it holds the CLI's own session records only, never credentials.

## Credits

- Upstream base: [zhuangzm/magpie-mistral-pool](https://github.com/zhuangzm/magpie-mistral-pool)
- Prior upstream & OAuth/billing/thinking work: [hxquan-q/magpie-mistral-code](https://github.com/hxquan-q/magpie-mistral-code), [songlairui/magpie-mistral-code](https://github.com/songlairui/magpie-mistral-code)

## Tests

```sh
npm test                                   # unit + contract tests, all against local mocks
node scripts/acp-smoke.mjs                 # real ACP text stream (needs a key)
node scripts/acp-tool-smoke.mjs            # real MCP tool round-trip (needs a key)
node scripts/billing-probe.mjs snapshot    # dual-pool balance snapshot
```

CI (`.github/workflows/ci.yml`) runs `node --test` and `npm pack --dry-run` on ubuntu / windows / macos × node 20/22/24. The `scripts/*.mjs` files hit the network and stay local, outside CI.

## Layout

| Path | Contents |
| --- | --- |
| `index.mjs` | plugin entry: provider, auth, billing, chat |
| `src/core.mjs` | constants, Vibe-surface model list, key-type detection, header cleanup |
| `src/billing.mjs` | subscription / budget reads mapped into Magpie usage windows |
| `src/thinking.mjs` | rewrites stored reasoning into Mistral's typed content parts |
| `src/proxy.mjs` | proxy lookup: option / environment / Windows system proxy, NO_PROXY rule matching |
| `src/transport.mjs` | 720 s / 300 s watchdogs, proxy, retry boundaries |
| `src/acp/` | ACP runtime, JSON-RPC, MCP server, OpenAI mapping, child config |
| `test/` | `node --test` unit and contract tests |
| `scripts/` | live smoke tests and the dual-pool billing probe |

## License

MIT, see [LICENSE](LICENSE). Mistral and Vibe are trademarks of Mistral AI.
