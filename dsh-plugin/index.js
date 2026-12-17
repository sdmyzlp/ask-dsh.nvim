/**
 * DSH host bridge for ask-dsh.nvim.
 *
 * The bridge has one job: accept a token-protected local HTTP request and
 * submit its text to an existing DSH session through the same session service
 * the Web composer uses. It does not wait for or return the model's answer.
 */
import { timingSafeEqual, randomBytes } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const name = 'dsh-ask-nvim'
export const inject = ['webServer', 'sessionController']

export const PROMPT_PATH = '/__ask-dsh/v1/prompt'
export const STATUS_PATH = '/__ask-dsh/v1/status'
export const DISCOVERY_VERSION = 1

const MAX_BODY_BYTES = 1024 * 1024
const PROMPT_TIMEOUT_MS = 30_000
const DEFAULT_DISCOVERY_FILE = '.dsh-ask-nvim.json'

class BridgeError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function discoveryPath(config) {
  const configured = config?.bridgeFile ?? process.env.ASK_DSH_BRIDGE_FILE
  return configured === undefined
    ? join(homedir(), DEFAULT_DISCOVERY_FILE)
    : resolve(configured)
}

function jsonResponse(res, status, value, headers = {}) {
  if (res.writableEnded) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(body)
}

function errorResponse(res, status, code, message, headers = {}) {
  jsonResponse(res, status, { ok: false, error: { code, message } }, headers)
}

function authorized(header, token) {
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${token}`)
  const supplied = Buffer.from(header)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      throw new BridgeError(413, 'payload-too-large', `request body exceeds ${MAX_BODY_BYTES} bytes`)
    }
    chunks.push(chunk)
  }
  if (size === 0) {
    throw new BridgeError(400, 'empty-body', 'request body is empty')
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BridgeError(400, 'invalid-json', 'request body is not valid JSON')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BridgeError(400, 'invalid-body', 'request body must be a JSON object')
  }
  return value
}

function validatePrompt(payload) {
  if (payload.v !== DISCOVERY_VERSION) {
    throw new BridgeError(400, 'unsupported-version', `expected v=${DISCOVERY_VERSION}`)
  }
  for (const field of ['sessionId', 'requestId', 'text']) {
    if (typeof payload[field] !== 'string' || payload[field].trim() === '') {
      throw new BridgeError(400, 'invalid-field', `${field} must be a non-empty string`)
    }
  }
  if (payload.sessionId.length > 512) {
    throw new BridgeError(400, 'invalid-field', 'sessionId is too long')
  }
  if (payload.requestId.length > 256) {
    throw new BridgeError(400, 'invalid-field', 'requestId is too long')
  }
  return payload
}

function statusForError(error) {
  if (error instanceof BridgeError) return error.status
  if (error?.code === 'session/not-found') return 404
  if (error?.code === 'session/agent-busy') return 409
  if (error?.code === 'gateway/bad-request' || error?.code === 'session/invalid-time-zone') return 400
  if (error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') return 504
  return 500
}

function errorCode(error) {
  return typeof error?.code === 'string' ? error.code : 'internal'
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function removeOwnDiscoveryFile(file, token) {
  try {
    const current = JSON.parse(readFileSync(file, 'utf8'))
    if (current.token === token) rmSync(file, { force: true })
  } catch {
    // The file may already be gone, or belong to a newer plugin activation.
  }
}

export function apply(ctx, config = {}) {
  const token = randomBytes(32).toString('hex')
  const bridgeFile = discoveryPath(config)
  const promptUrl = (origin) => `${origin}${PROMPT_PATH}`

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: PROMPT_PATH,
      auth: 'anonymous',
      handler: (req, res) => handlePrompt(req, res, ctx, token),
    }),
    'ask-nvim: prompt route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      auth: 'anonymous',
      handler: (req, res) => handleStatus(req, res, token),
    }),
    'ask-nvim: status route',
  )

  ctx.effect(() => {
    let timer
    let stopped = false

    const publish = () => {
      if (stopped) return true
      let origin
      try {
        origin = ctx.webServer.getOrigin()
      } catch {
        return false
      }
      mkdirSync(dirname(bridgeFile), { recursive: true, mode: 0o700 })
      const discovery = {
        version: DISCOVERY_VERSION,
        url: promptUrl(origin),
        statusUrl: `${origin}${STATUS_PATH}`,
        token,
        pid: process.pid,
      }
      writeFileSync(bridgeFile, `${JSON.stringify(discovery, null, 2)}\n`, { mode: 0o600 })
      try {
        chmodSync(bridgeFile, 0o600)
      } catch {
        // chmod is advisory on Windows; the file is already in the user profile.
      }
      ctx.logger?.info?.(`ask-nvim: listening at ${origin}; discovery file ${bridgeFile}`)
      return true
    }

    if (!publish()) {
      timer = setInterval(() => {
        if (publish() && timer !== undefined) {
          clearInterval(timer)
          timer = undefined
        }
      }, 50)
    }

    return () => {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      removeOwnDiscoveryFile(bridgeFile, token)
    }
  }, 'ask-nvim: discovery file')
}

async function handlePrompt(req, res, ctx, token) {
  if (req.method !== 'POST') {
    errorResponse(res, 405, 'method-not-allowed', 'use POST', { allow: 'POST' })
    return
  }
  if (!authorized(req.headers.authorization, token)) {
    errorResponse(res, 401, 'unauthorized', 'missing or invalid bridge token', {
      'www-authenticate': 'Bearer',
    })
    return
  }

  try {
    const payload = validatePrompt(await readJsonBody(req))
    await ctx.sessionController.prompt(
      {
        requestId: payload.requestId,
        sessionId: payload.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: payload.text }],
      },
      AbortSignal.timeout(PROMPT_TIMEOUT_MS),
    )
    jsonResponse(res, 202, { ok: true, requestId: payload.requestId })
  } catch (error) {
    const status = statusForError(error)
    errorResponse(res, status, errorCode(error), errorMessage(error))
    ctx.logger?.warn?.(
      `ask-nvim: prompt failed (${status} ${errorCode(error)}): ${errorMessage(error)}`,
    )
  }
}

function handleStatus(req, res, token) {
  if (req.method !== 'GET') {
    errorResponse(res, 405, 'method-not-allowed', 'use GET', { allow: 'GET' })
    return
  }
  if (!authorized(req.headers.authorization, token)) {
    errorResponse(res, 401, 'unauthorized', 'missing or invalid bridge token', {
      'www-authenticate': 'Bearer',
    })
    return
  }
  jsonResponse(res, 200, { ok: true, version: DISCOVERY_VERSION, pid: process.pid })
}
