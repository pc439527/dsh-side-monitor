/**
 * dsh-side-monitor — Host RPC contract + registration.
 *
 * Mounts POST /side-monitor/<endpoint> on the composition's webServer, the
 * same shape every shipped Host plugin that serves browser routes uses
 * (dsh-host-open-in-app): guard with Connection's trust fence + browser
 * authentication, then speak the Connection RPC wire.
 *
 * Why not connection.rpc.handle(): on DSH 0.2 that facade mounts its route
 * through owner.webServer — and cordis 4 refuses that read on the
 * shadow-bound context the facade ends up with (even when the plugin
 * declares webServer, the facade lands in one that has not), so the channel
 * silently never mounts and the drawer reports 'transport failure ... HTTP
 * 405'. Registering the prefix route directly is the working, shipped
 * pattern.
 *
 * Wire (matches the 0.2 browser half, dsh-client-connection):
 *   request  POST <channel>/<endpoint>   application/json
 *            { type: 'client-request', rpcId, method: <endpoint>, payload }
 *   response 200 { type: 'server-response', rpcId, result }
 *            result = { ok: true, value } | { ok: false, error: { code, message, details } }
 *
 * IMPORTANT: the result contract is exactly { ok, value } | { error } on every
 * DSH line (0.1.x and 0.2.x); version metadata travels inside the meta
 * endpoint's value payload, never on the result top level.
 * @module dsh-side-monitor/rpc
 */

import { createRequire } from 'node:module'
import crypto from 'node:crypto'
import { SampleRing } from './metrics.js'

/** Logical RPC channel owned by this plugin. */
export const RPC_CHANNEL = '/side-monitor'

/** Bump on any breaking change to the response/payload contract. */
export const PROTOCOL_VERSION = 4

/** Plugin version from package.json (kept in sync by the release process). */
const require = createRequire(import.meta.url)
export const PLUGIN_VERSION = require('../package.json').version

/** Endpoints on the channel. */
export const ENDPOINTS = Object.freeze({
  meta: 'meta',
  overview: 'overview',
  processes: 'processes',
  containers: 'containers',
  history: 'history',
  dockerInfo: 'dockerInfo',
})

/** History sampling cadence and retention (v0.6): 2s × 300 = 10 minutes. */
export const HISTORY_INTERVAL_MS = 2000
export const HISTORY_MAX_SAMPLES = 300
/** Upper bound of the sinceSeconds window a client may request. */
export const HISTORY_MAX_SINCE_SECONDS = 600


// one JSON POST body is bounded; collector payloads are tiny page requests
const MAX_BODY_BYTES = 1024 * 1024

/** Positive integer from config, or the default when absent/invalid. */
function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/**
 * Resolve the numeric tunables from composition config (guide §4: every
 * adjustable value belongs in config, not a hardcoded constant). Defaults equal
 * the historical hardcoded values, so an empty config is behaviour-preserving.
 * @param {object} config - composition-layer overrides.
 */
export function resolveLimits(config = {}) {
  return {
    historyIntervalMs: positiveInt(config.historyIntervalMs, HISTORY_INTERVAL_MS),
    historyMaxSamples: positiveInt(config.historyMaxSamples, HISTORY_MAX_SAMPLES),
    historyMaxSinceSeconds: positiveInt(config.historyMaxSinceSeconds, HISTORY_MAX_SINCE_SECONDS),
    maxBodyBytes: positiveInt(config.maxBodyBytes, MAX_BODY_BYTES),
  }
}

/** endpoint segment characters — rejects traversal and empty segments */
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

// Host runtime identity — stable for the lifetime of this plugin instance.
const HOST_STARTED_AT = Date.now()
const RUNTIME_ID = crypto.randomUUID()

/** Success branch — standard result shape { ok: true, value }. */
export function ok(value) {
  return { ok: true, value }
}

/** Error branch — standard result shape { ok: false, error }. */
export function err(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

/**
 * Pure RPC handler for the /side-monitor channel. Exported separately from
 * the cordis registration so tests can exercise the wire contract directly.
 *
 * DSH 0.2 invokes ConnectionRpcHandler as (endpoint, payload, signal, peer);
 * this handler reads only the first two, so both call shapes work.
 * @param collector - the system collector produced by createSystemCollector.
 * @param limits - resolved numeric limits (from resolveLimits); defaults match
 *   the historical constants so direct callers stay compatible.
 */
export function createRpcHandler(collector, history = new SampleRing(HISTORY_MAX_SAMPLES), limits = {}) {
  const maxSince = positiveInt(limits.historyMaxSinceSeconds, HISTORY_MAX_SINCE_SECONDS)
  return async (endpoint, payload) => {
    try {
      switch (endpoint) {
        case ENDPOINTS.meta:
          // v0.3: the value payload also carries fine-grained status
          // (per-source state + network probe + consistency) and the Host's
          // capabilities — both additive, so older browsers still work.
          return ok({
            protocolVersion: PROTOCOL_VERSION,
            pluginVersion: PLUGIN_VERSION,
            runtimeId: RUNTIME_ID,
            startedAt: HOST_STARTED_AT,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            ...(collector.metaInfo ? await collector.metaInfo() : {}),
          })
        case ENDPOINTS.overview:
          return ok(await collector.overview())
        case ENDPOINTS.processes:
          return ok(await collector.processes(payload || {}))
        case ENDPOINTS.containers: {
          const withStats = !!(payload && payload.stats)
          return ok(await collector.containers(withStats))
        }
        case ENDPOINTS.history: {
          const requested = Number(payload && payload.sinceSeconds)
          const since = Number.isFinite(requested) && requested > 0
            ? Math.min(maxSince, requested)
            : maxSince
          return ok({ intervalMs: positiveInt(limits.historyIntervalMs, HISTORY_INTERVAL_MS), sinceSeconds: since, samples: history.since(since) })
        }
        case ENDPOINTS.dockerInfo:
          return ok(await collector.dockerInfo())
        default:
          return err('internal', 'unknown endpoint: ' + String(endpoint))
      }
    } catch (error) {
      return err('internal', error instanceof Error ? error.message : String(error))
    }
  }
}

/** Channel-relative endpoint of an absolute path, or undefined outside it. */
export function endpointFromPath(channel, pathname) {
  if (!pathname.startsWith(channel + '/')) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  const segments = endpoint.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT_PATTERN.test(segment)) return undefined
  }
  return endpoint
}

/** Read one buffered JSON body; undefined when oversized, null when not JSON. */
async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > maxBytes) return { oversized: true }
  }
  try {
    return { value: JSON.parse(body) }
  } catch {
    return { value: null }
  }
}

/** Send the server-response envelope for one rpc result. */
function respondResult(res, rpcId, result) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
}

/** Error result for an unusable request (HTTP still 200, mirroring Connection). */
function respondError(res, rawRpcId, code, message) {
  const rpcId = typeof rawRpcId === 'string' && rawRpcId.length > 0 ? rawRpcId : 'invalid-request'
  respondResult(res, rpcId, err(code, message, { issues: [] }))
}

/**
 * Register the plugin's RPC channel — the shape every shipped Host plugin
 * serving browser routes uses: the plugin declares inject = [webServer,
 * connection] (lib/index.js) and mounts its own prefix route, guarded by
 * Connection's trust fence and browser authentication before anything is
 * reachable. Unloading the plugin disposes the effect, which unregisters
 * the route.
 * @param ctx - host plugin context. @param collector - the system collector
 * produced by createSystemCollector.
 */
/**
 * One history sample from an overview payload. Network = primary interface when
 * known, else the sum of non-null interface rates. Pure, so it is unit-tested.
 */
export function historySample(overview, nowMs = Date.now()) {
  const net = overview.network || { interfaces: [] }
  const ifaces = net.interfaces || []
  const primary = ifaces.find((i) => i.primary) || null
  const sumRate = (k) => ifaces.reduce((a, i) => a + (i[k] == null ? 0 : i[k]), 0)
  const io = overview.diskIo || null
  return {
    t: nowMs,
    cpu: overview.cpuUsage ?? null,
    mem: overview.memoryUsage ?? null,
    swap: overview.swap ? overview.swap.usage : null,
    load1: overview.load1 ?? null,
    netRx: primary ? primary.rxBytesPerSec ?? null : (ifaces.length ? sumRate('rxBytesPerSec') : null),
    netTx: primary ? primary.txBytesPerSec ?? null : (ifaces.length ? sumRate('txBytesPerSec') : null),
    diskRead: io ? io.readBytesPerSec : null,
    diskWrite: io ? io.writeBytesPerSec : null,
  }
}

/**
 * Feed the history ring. v0.7: when the collector exposes subscribeMetrics()
 * the ring is driven by the collector's single fixed-cadence sampler — the
 * same clock that produces overview() — instead of polling overview() on a
 * second, independent timer (the two interleaved timers were what made the
 * CPU percentage jitter). Collectors without that hook keep the legacy 2 s poll
 * so the handler contract stays compatible with test doubles.
 */
export function startHistorySampler(collector, ring, intervalMs = HISTORY_INTERVAL_MS) {
  if (typeof collector.subscribeMetrics === 'function') {
    const unsubscribe = collector.subscribeMetrics((snapshot) => {
      try { ring.push(historySample(snapshot)) } catch { /* skip sample */ }
    })
    return () => { if (typeof unsubscribe === 'function') unsubscribe() }
  }
  let inFlight = false
  const timer = setInterval(async () => {
    if (inFlight) return
    inFlight = true
    try { ring.push(historySample(await collector.overview())) } catch { /* skip sample */ } finally { inFlight = false }
  }, positiveInt(intervalMs, HISTORY_INTERVAL_MS))
  if (timer.unref) timer.unref()
  return () => clearInterval(timer)
}

export function registerSideMonitorRpc(ctx, collector, config = {}) {
  const limits = resolveLimits(config)
  const history = new SampleRing(limits.historyMaxSamples)
  const handler = createRpcHandler(collector, history, limits)
  ctx.effect(() => {
    const stopHistory = startHistorySampler(collector, history, limits.historyIntervalMs)
    // The sampler is lazy, but starting it with the plugin keeps overview() and
    // the history ring on one clock from the first request on.
    const stopSampler = typeof collector.start === 'function' ? collector.start() : undefined
    return () => {
      stopHistory()
      if (typeof stopSampler === 'function') stopSampler()
      if (typeof collector.dispose === 'function') collector.dispose()
    }
  }, 'side-monitor: sampler + history')
  ctx.effect(() => {
    const registered = ctx.webServer.register({
      kind: 'prefix',
      path: RPC_CHANNEL,
      handler: async (req, res) => {
        const rejection = ctx.connection.requestRejection(req)
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        const url = new URL(req.url || '/', 'http://dsh.local')
        const endpoint = endpointFromPath(RPC_CHANNEL, url.pathname)
        if (endpoint === undefined || req.method !== 'POST') {
          res.writeHead(404)
          res.end('not found')
          return
        }
        const header = req.headers['content-type'] || ''
        const mediaType = header.split(';')[0].trim().toLowerCase()
        if (mediaType !== 'application/json') {
          res.writeHead(415)
          res.end('content type must be application/json')
          return
        }
        const read = await readJsonBody(req, limits.maxBodyBytes)
        if (read.oversized) {
          res.writeHead(413)
          res.end('request body too large')
          return
        }
        if (read.value === null) {
          res.writeHead(400)
          res.end('body is not JSON')
          return
        }
        const body = read.value
        const isMessage = !!body && typeof body === 'object' && body.type === 'client-request'
          && typeof body.rpcId === 'string' && typeof body.method === 'string'
        if (!isMessage) {
          respondError(res, body && typeof body === 'object' ? body.rpcId : undefined,
            'gateway/bad-request', 'invalid client-request message')
          return
        }
        if (body.method !== endpoint) {
          respondError(res, body.rpcId, 'gateway/bad-request',
            'method ' + JSON.stringify(body.method) + ' does not match endpoint ' + JSON.stringify(endpoint))
          return
        }
        try {
          const result = await handler(endpoint, body.payload)
          respondResult(res, body.rpcId, result)
        } catch (error) {
          res.writeHead(500)
          res.end('handler failure: ' + String(error))
        }
      },
    })
    return () => { void registered() }
  }, 'side-monitor: rpc channel')
}
