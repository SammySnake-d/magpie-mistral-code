import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpBridge } from '../src/acp/runtime.mjs'
import { buildChildEnv, isVibeAcpAvailable, localVibeTools, prepareVibeHome, resolveVibeAcp, stableSessionsDir } from '../src/acp/config.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const fake = join(here, '..', 'fixtures', 'fake-vibe-acp.mjs')
const emptyHome = join(tmpdir(), 'magpie-acp-test-home')

function bridge(options = {}) {
  return new AcpBridge({
    apiKey: 'test-key',
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      sourceVibeHome: emptyHome,
      sessionsDir: join(tmpdir(), 'magpie-acp-test-sessions'),
      firstOutputMs: 5_000,
      idleMs: 5_000,
      relayAfterMs: 1_000,
      ...options,
    },
  })
}

function request(body) {
  return {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', 'x-session-id': body.session }),
    body: JSON.stringify(body.payload),
  }
}

function payload(extra = {}) {
  return {
    model: 'mistral-medium-latest',
    messages: [{ role: 'user', content: 'hello' }],
    stream: true,
    ...extra,
  }
}

test('ACP streams reasoning and text with usage', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'text-1',
      payload: payload(),
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /"reasoning_content":"thinking"/)
    assert.match(text, /"content":"ok:turn=1/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.match(text, /"prompt_tokens":100/)
    assert.match(text, /data: \[DONE\]/)
  } finally {
    await acp.dispose()
  }
})

test('localVibeTools reads a boolean, a word, or a list', () => {
  assert.deepEqual(localVibeTools(true), ['read_file', 'write_file', 'edit', 'bash'])
  assert.deepEqual(localVibeTools(undefined), ['read_file', 'write_file', 'edit', 'bash'])
  assert.deepEqual(localVibeTools(false), [])
  assert.deepEqual(localVibeTools('off'), [])
  assert.deepEqual(localVibeTools('all'), ['*'])
  assert.deepEqual(localVibeTools(' read_file , bash '), ['read_file', 'bash'])
})

test('prepareVibeHome keeps the CLI file and shell tools callable next to the bridge', () => {
  const vibeHome = join(tmpdir(), 'magpie-acp-local-tools')
  rmSync(vibeHome, { recursive: true, force: true })
  const saved = process.env.MAGPIE_VIBE_LOCAL_TOOLS
  const session = { vibeHome, model: 'mistral-medium-latest', effort: 'high', serverName: 'magpie_deadbeef' }
  const config = () => readFileSync(join(vibeHome, 'config.toml'), 'utf8')
  const prompt = () => readFileSync(join(vibeHome, 'prompts', 'magpie_bridge.md'), 'utf8')
  try {
    delete process.env.MAGPIE_VIBE_LOCAL_TOOLS
    prepareVibeHome(session)
    assert.match(config(), /enabled_tools = \["magpie_deadbeef_\*", "read_file", "write_file", "edit", "bash"\]/)
    assert.doesNotMatch(prompt(), /must not be called/)
    assert.match(prompt(), /read_file/)

    prepareVibeHome({ ...session, localTools: false })
    assert.match(config(), /enabled_tools = \["magpie_deadbeef_\*"\]\n/)
    assert.match(prompt(), /must not be called/)

    process.env.MAGPIE_VIBE_LOCAL_TOOLS = 'read_file,bash'
    prepareVibeHome(session)
    assert.match(config(), /enabled_tools = \["magpie_deadbeef_\*", "read_file", "bash"\]/)

    prepareVibeHome({ ...session, localTools: 'write_file,edit' })
    assert.match(config(), /enabled_tools = \["magpie_deadbeef_\*", "read_file", "bash"\]/)

    process.env.MAGPIE_VIBE_LOCAL_TOOLS = '0'
    prepareVibeHome(session)
    assert.match(config(), /enabled_tools = \["magpie_deadbeef_\*"\]\n/)
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_VIBE_LOCAL_TOOLS
    else process.env.MAGPIE_VIBE_LOCAL_TOOLS = saved
    rmSync(vibeHome, { recursive: true, force: true })
  }
})

test('ACP replays compacted history into the warm child without a restart', async () => {
  const acp = bridge()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'compact-1',
      payload: payload({ messages: [{ role: 'user', content: 'original request' }] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1/)

    const compacted = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'compact-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'compacted context summary' },
          { role: 'user', content: 'continue after compaction' },
        ],
      }),
    }))
    assert.equal(compacted.status, 200)
    assert.match(await compacted.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
    assert.equal(acp.stats.conversations, 1)

    const third = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'compact-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'compacted context summary' },
          { role: 'user', content: 'continue after compaction' },
          { role: 'assistant', content: 'ok:turn=2' },
          { role: 'user', content: 'next request' },
        ],
      }),
    }))
    assert.equal(third.status, 200)
    assert.match(await third.text(), /ok:turn=3/)
  } finally {
    await acp.dispose()
  }
})

test('ACP refuses an oversized replay with 413 and keeps the child warm', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'overflow-1',
        payload: payload({
          messages: [
            { role: 'user', content: 'x'.repeat(1024 * 1024 + 4096) },
            { role: 'user', content: 'retry marker' },
          ],
        }),
      })),
      (error) => error?.status === 413 && error?.code === 'REPLAY_OVERFLOW',
    )

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after overflow' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('CONTEXT_WINDOW tears down the warm child so a retry cold-rebuilds', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'ctx-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'ctx-1',
        payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_CONTEXT_WINDOW' }] }),
      })),
      (error) => error?.status === 400 && error?.code === 'CONTEXT_WINDOW',
    )
    assert.equal(acp.stats.live, 0)

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'ctx-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after the context window error' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=1/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('the incremental path refuses oversized single messages with 413', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-2',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'overflow-2',
        payload: payload({
          messages: [
            { role: 'user', content: 'warm up' },
            { role: 'user', content: 'x'.repeat(1024 * 1024 + 4096) },
            { role: 'user', content: 'retry marker' },
          ],
        }),
      })),
      (error) => error?.status === 413 && error?.code === 'REPLAY_OVERFLOW',
    )
    assert.equal(acp.stats.live, 1)

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-2',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after overflow' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('ACP parks a client tool call and resumes with its result', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-1', payload: first }))
    const text1 = await res1.text()
    assert.match(text1, /"finish_reason":"tool_calls"/)
    const match = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)","type":"function","function":\{"name":"read"/.exec(text1)
    assert.ok(match, text1)
    const id = match[1]

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'FILE CONTENTS' },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-1', payload: second }))
    const text2 = await res2.text()
    assert.match(text2, /"content":"tool:FILE CONTENTS"/)
    assert.match(text2, /"finish_reason":"stop"/)
  } finally {
    await acp.dispose()
  }
})

test('ACP answers a non-streaming request as one completion', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'plain-1',
      payload: payload({ stream: false }),
    }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, 'chat.completion')
    assert.match(body.choices[0].message.content, /ok:turn=1/)
    assert.equal(body.choices[0].finish_reason, 'stop')
    assert.equal(body.usage.prompt_tokens, 100)
  } finally {
    await acp.dispose()
  }
})

test('ACP maps a 402 prompt failure to a quota error', async () => {
  const acp = bridge()
  try {
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'quota-1',
        payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_402' }] }),
      })),
      (error) => error?.status === 402 && error?.code === 'AUTH_OR_QUOTA',
    )
  } finally {
    await acp.dispose()
  }
})

test('ACP rejects built-in tools and allows run_typescript', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'perm-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_PERMISSION' }] }),
    }))
    const text = await res.text()
    assert.match(text, /perm:reject_once\/allow_once/)
  } finally {
    await acp.dispose()
  }
})

test('ACP does not evict a session that is waiting on a client tool', async () => {
  const acp = bridge({ maxSessions: 1, relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cap-1',
      payload: first,
    }))
    assert.match(await res.text(), /"finish_reason":"tool_calls"/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'cap-2',
        payload: payload(),
      })),
      (error) => error?.status === 503 && error?.code === 'MAX_SESSIONS',
    )
  } finally {
    await acp.dispose()
  }
})

test('ACP truncates an oversized tool result before replaying it', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'big-tool-1',
      payload: first,
    }))
    const text1 = await res1.text()
    const id = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)"/.exec(text1)?.[1]
    assert.ok(id, text1)

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"large.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'x'.repeat(300 * 1024) },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'big-tool-1',
      payload: second,
    }))
    const text2 = await res2.text()
    assert.match(text2, /\[truncated 45056 bytes by Magpie ACP bridge\]/)
    assert.ok(text2.length < 300 * 1024)
  } finally {
    await acp.dispose()
  }
})

test('ACP forwards OpenAI image_url parts as image prompt blocks', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'image-1',
      payload: payload({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        }],
      }),
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /\[image\]/)
  } finally {
    await acp.dispose()
  }
})

test('ACP mutex recovers when a queued request aborts while waiting for the lock', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'mutex-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] }),
    }))
    const text1 = await res1.text()
    const id = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)"/.exec(text1)?.[1]
    assert.ok(id, text1)

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'DONE' },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'mutex-1', payload: second }))
    const reader2 = res2.body.getReader()

    // Queue a third request while res2 stream is still holding the lock, then abort it.
    const abortCtl = new AbortController()
    const queued = acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'mutex-1', payload: payload() }),
      signal: abortCtl.signal,
    })
    setTimeout(() => abortCtl.abort(new DOMException('cancelled waiter', 'AbortError')), 20)
    await assert.rejects(queued, (error) => error?.code === 'ABORTED')

    // Drain res2 so it releases the lock.
    while (!(await reader2.read()).done) {}

    // A subsequent request on the same session must acquire the lock immediately and succeed.
    const res4 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'mutex-1',
      payload: payload({ messages: [{ role: 'user', content: 'after abort' }] }),
    }))
    assert.equal(res4.status, 200)
    assert.match(await res4.text(), /ok:turn=/)
    assert.equal(acp.stats.activeRequests, 0)
  } finally {
    await acp.dispose()
  }
})

test('buildChildEnv puts an explicit proxyUrl ahead of the environment', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-option'),
    apiKey: 'test-key',
    proxyUrl: 'http://127.0.0.1:1080',
    base: { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890' },
  })
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:1080')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:1080')
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:1080')
  const bypass = env.NO_PROXY.split(",")
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(bypass.includes(host), env.NO_PROXY)
})

test('buildChildEnv follows the system proxy when nothing is configured', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-system'),
    apiKey: 'test-key',
    probe: () => ({ proxy: '127.0.0.1:7899', bypass: ['internal.example'] }),
    base: {},
  })
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7899')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7899')
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7899')
  const bypass = env.NO_PROXY.split(",")
  assert.ok(bypass.includes('internal.example'), env.NO_PROXY)
  assert.ok(bypass.includes('127.0.0.1'), env.NO_PROXY)
})

test('buildChildEnv stays direct when the option says none', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-none'),
    apiKey: 'test-key',
    proxyUrl: 'none',
    base: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    probe: () => ({ proxy: '127.0.0.1:7899' }),
  })
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) assert.equal(env[key], undefined, key)
  const bypass = env.NO_PROXY.split(",")
  assert.ok(bypass.includes('127.0.0.1'), env.NO_PROXY)
})

test('buildChildEnv scrubs a lowercase no_proxy instead of leaking it to the child', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-lowercase'),
    apiKey: 'test-key',
    proxyUrl: 'http://127.0.0.1:1080',
    base: { http_proxy: 'http://127.0.0.1:7890', no_proxy: 'intranet.example' },
  })
  assert.equal(env.no_proxy, undefined, 'lowercase no_proxy must not survive')
  assert.equal(env.http_proxy, undefined, 'lowercase http_proxy must not survive')
  const bypass = env.NO_PROXY.split(',')
  assert.ok(bypass.includes('intranet.example'), env.NO_PROXY)
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(bypass.includes(host), env.NO_PROXY)
})

test('prepareVibeHome pins the session storage root for prefix-cache hits', () => {
  const sessions = join(tmpdir(), 'magpie-acp-prepare-sessions')
  const first = join(tmpdir(), 'magpie-acp-prepare-a')
  const second = join(tmpdir(), 'magpie-acp-prepare-b')
  for (const dir of [first, second]) rmSync(dir, { recursive: true, force: true })
  const shared = {
    model: 'mistral-medium-latest',
    effort: 'high',
    serverName: 'magpie_deadbeef',
    sessionsDir: sessions,
  }
  prepareVibeHome({ vibeHome: first, ...shared })
  prepareVibeHome({ vibeHome: second, ...shared })
  const firstConfig = readFileSync(join(first, 'config.toml'), 'utf8')
  const secondConfig = readFileSync(join(second, 'config.toml'), 'utf8')
  assert.equal(firstConfig, secondConfig)
  assert.match(firstConfig, /\[session_logging\]\nenabled = true\nsave_dir = /)
  assert.ok(firstConfig.includes(JSON.stringify(sessions)), firstConfig)
  assert.match(firstConfig, /generate_titles = false/)
  assert.equal(
    readFileSync(join(first, 'prompts', 'magpie_bridge.md'), 'utf8'),
    readFileSync(join(second, 'prompts', 'magpie_bridge.md'), 'utf8'),
  )
})

test('bridges reuse a deterministic server name and storage root per key', () => {
  const one = bridge()
  const two = bridge()
  const other = new AcpBridge({
    apiKey: 'another-key',
    options: { sessionsDir: join(tmpdir(), 'magpie-acp-other-sessions') },
  })
  assert.equal(one.serverName, two.serverName)
  assert.notEqual(one.serverName, other.serverName)
  assert.match(one.serverName, /^magpie_[0-9a-f]{8}$/)
  assert.equal(
    one.sessionsDir,
    stableSessionsDir(one.apiKey, join(tmpdir(), 'magpie-acp-test-sessions')),
  )
  const base = join(tmpdir(), 'magpie-acp-storage-base')
  assert.equal(stableSessionsDir('key-a', base), stableSessionsDir('key-a', base))
  assert.notEqual(stableSessionsDir('key-a', base), stableSessionsDir('key-b', base))
})

test('ACP keeps the child warm when the client cancels the stream mid-turn', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cancel-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    const slow = payload({
      messages: [
        { role: 'user', content: 'warm up' },
        { role: 'user', content: 'TRIGGER_SLOW' },
      ],
    })
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cancel-1',
      payload: slow,
    }))
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel(new Error('client went away'))

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cancel-1',
      payload: slow,
    }))
    assert.equal(retry.status, 200)
    const text = await retry.text()
    assert.match(text, /slow:turn=3/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('ACP keeps the child warm when the caller aborts mid-turn', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'abort-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    const slow = payload({
      messages: [
        { role: 'user', content: 'warm up' },
        { role: 'user', content: 'TRIGGER_SLOW' },
      ],
    })
    const abortCtl = new AbortController()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'abort-1', payload: slow }),
      signal: abortCtl.signal,
    })
    const reader = res.body.getReader()
    setTimeout(() => abortCtl.abort(new DOMException('cancelled mid-turn', 'AbortError')), 30)
    await assert.rejects(
      (async () => {
        while (!(await reader.read()).done) {}
      })(),
      (error) => error?.code === 'ABORTED',
    )

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'abort-1',
      payload: slow,
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /slow:turn=3/)
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('ACP recycles the child if an abandoned prompt fails to settle in time', async () => {
  const acp = bridge({ cancelSettleMs: 50 })
  try {
    const abortCtl = new AbortController()
    const slow = payload({ messages: [{ role: 'user', content: 'TRIGGER_SLOW IGNORE_CANCEL' }] })
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'stuck-1', payload: slow }),
      signal: abortCtl.signal,
    })
    const reader = res.body.getReader()
    setTimeout(() => abortCtl.abort(new DOMException('cancelled', 'AbortError')), 20)
    await assert.rejects(
      (async () => {
        while (!(await reader.read()).done) {}
      })(),
      (error) => error?.code === 'ABORTED',
    )

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'stuck-1',
      payload: payload({ messages: [{ role: 'user', content: 'fresh child' }] }),
    }))
    assert.equal(retry.status, 200)
    // Recycled child starts a fresh process at turn=1.
    assert.match(await retry.text(), /ok:turn=1/)
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('resolveVibeAcp falls back to ~/.local/bin and isVibeAcpAvailable checks executability', () => {
  const home = mkdtempSync(join(tmpdir(), 'magpie-vibe-home-'))
  try {
    const localBin = join(home, '.local', 'bin')
    mkdirSync(localBin, { recursive: true })
    const binName = process.platform === 'win32' ? 'vibe-acp.exe' : 'vibe-acp'
    const binPath = join(localBin, binName)
    writeFileSync(binPath, '#!/bin/sh\nexit 0\n', 'utf8')
    if (process.platform !== 'win32') chmodSync(binPath, 0o755)

    const resolved = resolveVibeAcp(undefined, { env: { PATH: '' }, home })
    assert.equal(resolved, binPath)
    assert.equal(isVibeAcpAvailable(binPath, { env: { PATH: '' }, home }), true)
    assert.equal(isVibeAcpAvailable(join(home, 'missing-vibe-acp'), { env: { PATH: '' }, home }), false)
    assert.equal(isVibeAcpAvailable(home, { env: { PATH: '' }, home }), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('AcpBridge maps spawn ENOENT to ACP_UNAVAILABLE (503)', async () => {
  const acp = bridge({
    vibeAcpPath: join(tmpdir(), `nonexistent-vibe-acp-${Date.now()}`),
    vibeAcpArgs: [],
  })
  try {
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'enoent-1',
        payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
      })),
      (error) => error?.code === 'ACP_UNAVAILABLE' && error?.status === 503,
    )
  } finally {
    await acp.dispose()
  }
})
