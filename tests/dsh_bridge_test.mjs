import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  PROMPT_PATH,
  STATUS_PATH,
  apply,
} from '../dsh-plugin/index.js'

async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ask-dsh-bridge-test-'))
  const bridgeFile = join(dir, 'bridge.json')
  const routes = new Map()
  const cleanups = []
  const state = {
    calls: [],
    promptImpl: async () => ({ accepted: true }),
    logs: [],
  }
  let origin
  const ctx = {
    webServer: {
      getOrigin: () => origin,
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    sessionController: {
      prompt(request, signal) {
        state.calls.push({ request, signal })
        return state.promptImpl(request, signal)
      },
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: {
      info: (message) => state.logs.push(message),
      warn: (message) => state.logs.push(message),
      error: (message) => state.logs.push(message),
    },
  }
  const server = createServer((req, res) => {
    const route = routes.get(new URL(req.url, 'http://127.0.0.1').pathname)
    if (!route) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      res.writeHead(500)
      res.end(String(error))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  apply(ctx, { bridgeFile })

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    for (const cleanup of cleanups.reverse()) cleanup()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
  t.after(close)
  return { bridgeFile, close, origin, state }
}

function post(harness, payload, token = readDiscovery(harness).token) {
  return fetch(harness.origin + PROMPT_PATH, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

function readDiscovery(harness) {
  return JSON.parse(readFileSync(harness.bridgeFile, 'utf8'))
}

test('publishes a discovery file and token-protected status endpoint', async (t) => {
  const h = await harness(t)
  const discovery = readDiscovery(h)

  assert.equal(discovery.version, 1)
  assert.equal(discovery.url, h.origin + PROMPT_PATH)
  assert.equal(discovery.statusUrl, h.origin + STATUS_PATH)
  assert.equal(typeof discovery.token, 'string')
  assert.equal(discovery.token.length, 64)
  assert.equal(discovery.pid, process.pid)

  const unauthorized = await fetch(discovery.statusUrl)
  assert.equal(unauthorized.status, 401)
  assert.equal((await unauthorized.json()).error.code, 'unauthorized')

  const status = await fetch(discovery.statusUrl, {
    headers: { authorization: `Bearer ${discovery.token}` },
  })
  assert.equal(status.status, 200)
  assert.deepEqual(await status.json(), { ok: true, version: 1, pid: process.pid })

  const wrongMethod = await fetch(discovery.statusUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${discovery.token}` },
  })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET')
})

test('submits a v1 prompt as one queued ordinary user message', async (t) => {
  const h = await harness(t)
  const payload = {
    v: 1,
    sessionId: 'session-test',
    requestId: 'request-123',
    text: 'Why does this fail?\n\nFile: /tmp/demo.py\nLines: 2-3',
  }
  const response = await post(h, payload)

  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { ok: true, requestId: 'request-123' })
  assert.equal(h.state.calls.length, 1)
  const { request, signal } = h.state.calls[0]
  assert.equal(request.sessionId, 'session-test')
  assert.equal(request.requestId, 'request-123')
  assert.equal(request.mode, 'queue')
  assert.deepEqual(request.content, [{ type: 'text', text: payload.text }])
  assert.ok(signal instanceof AbortSignal)
})

test('rejects bad methods, credentials, versions, fields, and JSON', async (t) => {
  const h = await harness(t)
  const { token } = readDiscovery(h)

  const get = await fetch(h.origin + PROMPT_PATH)
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('allow'), 'POST')

  const noToken = await fetch(h.origin + PROMPT_PATH, { method: 'POST', body: '{}' })
  assert.equal(noToken.status, 401)
  assert.equal((await noToken.json()).error.code, 'unauthorized')

  const wrongToken = await post(h, {}, 'not-the-token')
  assert.equal(wrongToken.status, 401)

  const badJson = await post(h, '{not json', token)
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).error.code, 'invalid-json')

  const version = await post(h, {
    v: 2, sessionId: 's', requestId: 'r', text: 'hello',
  }, token)
  assert.equal(version.status, 400)
  assert.equal((await version.json()).error.code, 'unsupported-version')

  for (const field of ['sessionId', 'requestId', 'text']) {
    const payload = { v: 1, sessionId: 's', requestId: 'r', text: 'hello' }
    payload[field] = '  '
    const invalid = await post(h, payload, token)
    assert.equal(invalid.status, 400, field)
    assert.equal((await invalid.json()).error.code, 'invalid-field')
  }

  // The rejected requests must never reach the session service.
  assert.equal(h.state.calls.length, 0)
})

test('returns DSH errors as JSON and keeps useful status codes', async (t) => {
  const h = await harness(t)
  const payload = { v: 1, sessionId: 'missing', requestId: 'r', text: 'hello' }

  h.state.promptImpl = async () => {
    throw Object.assign(new Error('session missing was not found'), { code: 'session/not-found' })
  }
  const notFound = await post(h, payload)
  assert.equal(notFound.status, 404)
  assert.deepEqual(await notFound.json(), {
    ok: false,
    error: { code: 'session/not-found', message: 'session missing was not found' },
  })

  h.state.promptImpl = async () => {
    throw Object.assign(new Error('already busy'), { code: 'session/agent-busy' })
  }
  const busy = await post(h, payload)
  assert.equal(busy.status, 409)
  assert.equal((await busy.json()).error.code, 'session/agent-busy')

  h.state.promptImpl = async () => {
    throw new Error('unexpected failure')
  }
  const unexpected = await post(h, payload)
  assert.equal(unexpected.status, 500)
  assert.deepEqual(await unexpected.json(), {
    ok: false,
    error: { code: 'internal', message: 'unexpected failure' },
  })
})

test('retries discovery-file publication until the web server has an origin', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-dsh-origin-test-'))
  const bridgeFile = join(dir, 'bridge.json')
  let origin = undefined
  const ctx = {
    webServer: {
      getOrigin: () => {
        if (origin === undefined) throw new Error('not listening yet')
        return origin
      },
      register: () => () => {},
    },
    sessionController: { prompt: async () => ({ accepted: true }) },
    effect: (fn) => { fn() },
    logger: { info() {}, warn() {}, error() {} },
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  apply(ctx, { bridgeFile })
  assert.equal(existsSync(bridgeFile), false)
  origin = 'http://127.0.0.1:45678'
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(JSON.parse(readFileSync(bridgeFile, 'utf8')).url, origin + PROMPT_PATH)
})

test('removes only its own discovery file during cleanup', async (t) => {
  const h = await harness(t)
  const discovery = readDiscovery(h)
  await h.close()
  assert.equal(existsSync(h.bridgeFile), false)

  // A newer activation owns the path now; an old cleanup must not delete it.
  const dir = mkdtempSync(join(tmpdir(), 'ask-dsh-cleanup-test-'))
  const bridgeFile = join(dir, 'bridge.json')
  let cleanup
  const ctx = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1111',
      register: () => () => {},
    },
    sessionController: { prompt: async () => ({ accepted: true }) },
    effect: (fn) => {
      const result = fn()
      if (typeof result === 'function') cleanup = result
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, { bridgeFile })
  const newer = JSON.stringify({ ...JSON.parse(readFileSync(bridgeFile, 'utf8')), token: discovery.token })
  writeFileSync(bridgeFile, newer)
  cleanup()
  assert.equal(existsSync(bridgeFile), true)
  rmSync(dir, { recursive: true, force: true })
})
