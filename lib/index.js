/**
 * dsh-side-monitor — Host half.
 *
 * Mounts one thing: the read-only system/process/docker collector behind the
 * /side-monitor RPC channel (registered through DSH Connection, so only
 * authenticated requests reach it). The browser half (the ./client entry)
 * registers the sidebar trigger (sidebar.footer.action) and the monitor drawer
 * (shell.overlay). @module dsh-side-monitor
 */
import { createSystemCollector } from './collectors.js'
import { registerSideMonitorRpc } from './rpc.js'

/** Stable cordis plugin name (matches the cordis.patch.yml insert id). */
export const name = 'side-monitor'

/**
 * Required services, mirroring the shipped Host plugins that mount Web routes
 * (dsh-host-open-in-app): the connection service owns the RPC channel and the
 * web carrier mounts it. DSH web profiles provide both through dsh-web-app.
 */
export const inject = ['connection', 'webServer']

/**
 * Composition config. Every tunable lives here so cordis.yml can adjust it
 * without a code change (guide §4.2); each key defaults to the historical
 * hardcoded value, so an empty/absent config is behaviour-preserving.
 *
 * @typedef {object} Config
 * @property {number} [historyIntervalMs]   history sample cadence (default 2000)
 * @property {number} [historyMaxSamples]   history ring capacity (default 300)
 * @property {number} [historyMaxSinceSeconds] max client history window (default 600)
 * @property {number} [maxBodyBytes]        one JSON POST body cap (default 1048576)
 * @property {number} [maxProcessLimit]     max process page size (default 200)
 * @property {string} [platform]            collector platform override
 * @property {string} [procRoot]            /proc root override
 * @property {string} [sysRoot]             /sys root override
 * @property {string} [fsRoot]              filesystem root override
 */

/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param {Config} config - composition-layer overrides.
 */
export function apply(ctx, config = {}) {
  const collector = createSystemCollector(config)
  registerSideMonitorRpc(ctx, collector, config)
}
