/**
 * dsh-side-monitor — Host collectors (read-only).
 *
 * Pulls CPU / memory / load / uptime / network / disk / processes, and Docker
 * state from the local Engine API. Everything is read-only: no control
 * operations, no arbitrary command execution, no arbitrary Docker API proxy.
 *
 * v0.2 additions:
 *   - Root abstraction (procRoot / sysRoot / fsRoot) with automatic Host Mount
 *     Mode detection: when /host/proc, /host/sys or /host/root are mounted
 *     read-only, metrics come from the HOST instead of the DSH container.
 *   - MonitorEnvironment (mode / systemSource / processSource / dockerSource /
 *     hostname) so the UI can label exactly where each metric originates.
 *   - Disk collection via /proc/mounts + statfs (no df subprocess), multi-mount
 *     with same-device dedup.
 *   - Host-side process search/sort/pagination with PPID and source.
 *   - Structured Docker ports (hostIp / hostPort / containerPort / protocol)
 *     and health status.
 *
 * v0.2.1 — Host metrics accuracy:
 *   - Load / uptime / cpuinfo / osrelease / os-release all read from the
 *     resolved host roots instead of os.* (os.loadavg/os.uptime/os.cpus/
 *     os.type/os.release). Host OS comes from /etc/os-release.
 *   - Network interfaces no longer use os.networkInterfaces(): IPv4 addresses
 *     come from /proc/net/fib_trie (local /32) mapped to interfaces via
 *     /proc/net/route connected subnets; IPv6 from /proc/net/if_inet6.
 *   - Disk same-device dedup now keys on mountinfo major:minor (not total|used).
 *   - Process elapsed/uptime uses the host /proc/uptime.
 *   - Docker stats return an explicit status/error, and per-container stats
 *     failures are surfaced (statsError) instead of silently skipped.
 *   - Environment now carries concrete per-item sources and a host/container
 *     consistency self-check (read-only mount + PID-namespace isolation).
 * @module dsh-side-monitor/collectors
 */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFile as execFileCb, execFileSync } from 'node:child_process'
import { parseProcStatCpus, cpuPercent, parseDiskstats, rateBetween, parseLoadavgTasks, normalizeThermal } from './metrics.js'
import { createDarwinProvider } from './darwin.js'

// Linux USER_HZ (clock ticks per second) used by /proc/<pid>/stat.
const CLK_TCK = 100
// Default page size of process rows returned to the client.
const DEFAULT_PROCESS_LIMIT = 50
// Hard cap on the process page size (a single RPC response).
const MAX_PROCESS_LIMIT = 200
// Process scan snapshot cache window (ms).
const PROCESS_SCAN_CACHE_MS = 1500
// Disk collection cache window (ms).
const DISK_CACHE_MS = 10_000
// Docker container-list cache window (ms).
const DOCKER_LIST_CACHE_MS = 5_000
// Per-container Docker stats cache window (ms).
const DOCKER_STATS_CACHE_MS = 3_000
// Docker socket path.
const DOCKER_SOCKET = '/var/run/docker.sock'

// Host Mount Mode network: /proc/net is net-namespace scoped, so even a
// /host/proc bind still shows the DSH container's interfaces. Read the real
// host netns through a short-lived read-only container that shares the host
// network namespace (cat of /proc/net files only — no ports, --rm).
//
// v0.3 perf: the probe is expensive (docker run), so it runs at most every
// NET_NS_CACHE_MS (3× less often than before) and NEVER blocks the overview
// poll — a stale snapshot is returned while the refresh happens in the
// background; network() diffs only against a genuinely new snapshot.
const NET_NS_CACHE_MS = 15_000
const NET_PROBE_IMAGE = 'curlimages/curl:8.11.1'
const NET_PROBE_NAME = 'dsh-netprobe'
let netNsCache = null // { files, ts }
let netNsInflight = null

function execFileP(cmd, args) {
  return new Promise((resolve, reject) => {
    execFileCb(cmd, args, { timeout: 8_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

/** Map Linux statfs magic numbers to friendly names for the disk panel. */
const FS_TYPE_NAMES = { 0xef53: 'ext4', 0x9123683e: 'btrfs', 0x58465342: 'xfs', 0x1021994: 'tmpfs', 0x2fc12fc1: 'zfs', 0x6969: 'nfs' }
function fsTypeName(t) { return FS_TYPE_NAMES[t] || 'fs' }

/**
 * Snapshot of the host netns proc files ({dev, route, trie, v6}) — cached and
 * coalesced so concurrent polls share a single probe. Returns null when the
 * probe fails (image missing, docker busy) — callers then fall back to
 * /host/proc (the container's own netns view).
 */
async function refreshHostNetNs() {
  const now = Date.now()
  if (netNsCache && now - netNsCache.ts < NET_NS_CACHE_MS) return netNsCache.files
  if (!netNsInflight) {
    netNsInflight = (async () => {
      try {
        const out = await execFileP('docker', [
          'run', '--rm', '--pull=never', '--net=host', '--name', NET_PROBE_NAME,
          '--entrypoint', 'sh', NET_PROBE_IMAGE, '-c',
          'cat /proc/net/dev; echo ===ROUTE===; cat /proc/net/route; echo ===TRIE===; cat /proc/net/fib_trie; echo ===V6===; cat /proc/net/if_inet6',
        ])
        netNsCache = { files: splitNetSnapshot(out), ts: Date.now() }
        return netNsCache.files
      } catch (e) {
        netNsCache = { files: null, ts: Date.now() }
        return null
      } finally {
        netNsInflight = null
      }
    })()
  }
  return netNsInflight
}

/**
 * v0.3: current netns snapshot WITHOUT blocking the overview poll — fresh cache
 * is returned as-is; a stale/absent cache triggers a background refresh and the
 * previous snapshot is returned (network() keeps the last rates, so a slightly
 * stale snapshot never zeroes the counters). Returns null only before the very
 * first probe has completed (callers fall back to the container's own netns).
 */
function netNsSnapshot() {
  const now = Date.now()
  if (netNsCache && now - netNsCache.ts < NET_NS_CACHE_MS) return netNsCache.files
  void refreshHostNetNs()
  return netNsCache ? netNsCache.files : null
}

/** Split the netprobe output (marker-separated) into the four proc texts. */
function splitNetSnapshot(out) {
  const files = { dev: [], route: [], trie: [], v6: [] }
  let current = 'dev'
  for (const line of String(out || '').split('\n')) {
    const m = line.match(/^===(\w+)===$/)
    if (m) { current = m[1].toLowerCase(); files[current] = files[current] || []; continue }
    files[current].push(line)
  }
  return { dev: files.dev.join('\n'), route: files.route.join('\n'), trie: files.trie.join('\n'), v6: files.v6.join('\n') }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8') } catch { return null }
}

function exists(p) {
  try { return fs.existsSync(p) } catch { return false }
}

function round1(n) { return Math.round(n * 10) / 10 }
function round2(n) { return Math.round(n * 100) / 100 }
function clampInt(n, lo, hi) {
  const v = Number.isFinite(n) ? Math.floor(n) : lo
  return Math.max(lo, Math.min(hi, v))
}

/** Decode /proc/mounts octal escapes (space is \040, etc.). */
function unescapeMount(s) {
  return s.replace(/\\([0-7]{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8)))
}

/** Minimal unix-socket GET for the Docker Engine API. */
function dockerGet(sockPath, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sockPath, path: p, method: 'GET' }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(data)) } catch (e) { reject(new Error('docker: bad json: ' + e.message)) }
        } else {
          reject(new Error('docker ' + res.statusCode + ': ' + data.slice(0, 200)))
        }
      })
    })
    req.on('error', reject)
    req.setTimeout(3000, () => { req.destroy(new Error('docker: timeout')) })
    req.end()
  })
}

/** Run a small concurrency-limited map. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let i = 0
  async function worker() {
    while (i < items.length) {
      const idx = i++
      try { results[idx] = await fn(items[idx], idx) } catch (e) { results[idx] = { __error: e instanceof Error ? e.message : String(e) } }
    }
  }
  const workers = []
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(worker())
  await Promise.all(workers)
  return results
}

/**
 * Parse /proc/cpuinfo text.
 * `logical` counts 'processor' lines (logical CPUs, incl. SMT threads);
 * `physical` counts unique (physical id, core id) pairs — the real core
 * count (null when not advertised, e.g. some ARM boards).
 */
export function parseCpuInfo(text) {
  const info = { logical: 0, physical: null, model: null, clockMhz: null }
  if (!text) return info
  let phys = null
  let core = null
  let seenPhysical = false
  const pairs = new Set()
  function finalize() {
    if (phys != null || core != null) pairs.add((phys == null ? '' : phys) + '|' + (core == null ? '' : core))
  }
  for (const line of text.split('\n')) {
    const t = line.trim()
    const colon = t.indexOf(':')
    if (colon < 0) continue
    const key = t.slice(0, colon).trim()
    const val = t.slice(colon + 1).trim()
    if (key === 'processor') { finalize(); info.logical++; phys = null; core = null }
    else if (key === 'physical id') { seenPhysical = true; phys = val }
    else if (key === 'core id') core = val
    else if (key === 'model name' && !info.model) info.model = val
    else if (key === 'Hardware' && !info.model) info.model = val
    else if (key === 'Processor' && !info.model) info.model = val
    else if (key === 'cpu MHz' && info.clockMhz == null && Number.isFinite(parseFloat(val))) info.clockMhz = parseFloat(val)
  }
  finalize()
  info.logical = info.logical || 1
  info.physical = seenPhysical && pairs.size > 0 ? pairs.size : null
  return info
}

/**
 * v0.3: extract the numeric exit code from a Docker status string like
 * "Exited (137) 5 seconds ago" (null when not an exited status).
 */
export function parseExitCode(status) {
  if (!status) return null
  const m = String(status).match(/^Exited\s+\((\d+)\)/)
  return m ? parseInt(m[1], 10) : null
}

/**
 * v0.3: a container is an "issue" when it is crash-looping (restarting), dead,
 * unhealthy, health-starting, or exited with a NON-ZERO code. Cleanly stopped
 * containers (exit 0) are NOT issues — that is the stopped/issue semantic
 * split requested for v0.3.
 */
export function isIssueContainer(state, health, exitCode) {
  if (state === 'restarting' || state === 'dead') return true
  if (health === 'unhealthy' || health === 'starting') return true
  if (state === 'exited' && exitCode != null && exitCode !== 0) return true
  return false
}

/** v0.3: a container counts as "stopped" only when it exited cleanly (code 0). */
export function isStoppedContainer(state, exitCode) {
  return state === 'exited' && (exitCode == null || exitCode === 0)
}

/**
 * @param {object} config - composition-layer config (procRoot / sysRoot /
 *   fsRoot overrides; reserved refresh caps).
 */
export function createSystemCollector(config = {}) {
  const platform = config.platform || os.platform()
  // Configurable cap on one process page (guide §4.2); clamped to the same
  // hard ceiling as before, so an absent/invalid value keeps prior behaviour.
  const requestedProcessLimit = Number(config.maxProcessLimit)
  const maxProcessLimit = Number.isFinite(requestedProcessLimit) && requestedProcessLimit > 0
    ? Math.min(MAX_PROCESS_LIMIT, Math.floor(requestedProcessLimit))
    : MAX_PROCESS_LIMIT
  const isWindows = platform === 'win32'
  // An explicit `procRoot` is a /proc fixture or a Host Mount bind: it forces
  // the Linux readers even when the process runs on macOS (unit tests rely on
  // this to exercise the /proc path on any host).
  const isDarwin = platform === 'darwin' && config.procRoot == null

  // macOS has no /proc. Use the native provider (sysctl / vm_stat / df / ps /
  // netstat) which returns the same shapes as the Linux readers. Injectable so
  // the parsers are testable without a Mac in CI.
  const darwinProvider = isDarwin ? (config.darwinProvider || createDarwinProvider()) : null

  // Windows has no /proc. Use built-in Node APIs for CPU/memory/network and a
  // constrained PowerShell/CIM bridge for disks and processes. The provider is
  // injectable so this path is testable without requiring Windows in CI.
  function powershellJson(script) {
    try {
      const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script + ' | ConvertTo-Json -Compress -Depth 4'], { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
      if (!out.trim()) return []
      const value = JSON.parse(out.replace(/^\uFEFF/, '').trim())
      return Array.isArray(value) ? value : [value]
    } catch { return [] }
  }
  const windowsProvider = config.windowsProvider || {
    disks: () => powershellJson("Get-CimInstance Win32_LogicalDisk -Filter \"DriveType=3\" | Select-Object DeviceID,VolumeName,FileSystem,Size,FreeSpace"),
    processes: () => powershellJson("Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate"),
    system: () => powershellJson("Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed")[0] || null,
  }

  // ---- Read-root resolution (Host Mount Mode) ----------------------------
  // Prefer a read-only host bind-mount when present, else the container's own
  // view. Explicit config wins over auto-detection.
  const procRoot = config.procRoot || (isWindows || isDarwin ? null : (exists('/host/proc/stat') ? '/host/proc' : '/proc'))
  const sysRoot = config.sysRoot || (isWindows || isDarwin ? null : (exists('/host/sys') ? '/host/sys' : '/sys'))
  const fsRoot = config.fsRoot || (isWindows || isDarwin ? null : (exists('/host/root') ? '/host/root' : '/'))
  const hostMetrics = isWindows || isDarwin || procRoot !== '/proc'

  let cpuPrev = null
  let perCpuPrev = null // Map<index, { total, idle }>
  let diskIoPrev = null // { t, devices: Map<name, { readBytes, writeBytes }> }
  let netPrev = null
  let lastNetFilesRef = null
  let lastNetRates = null
  let procPrev = null
  let procTotalCpuPrev = null
  let diskCache = null
  let uidMap = null
  let uidMapRoot = null
  let dockerApiVersion = null
  let dockerListCache = null
  const dockerStatsCache = new Map() // id -> { value, ts }
  let procScanCache = null // { value: rows[], ts }
  let sourcesCache = null
  let consistencyCache = null

  function userName(uid) {
    if (isWindows) return 'Windows'
    const root = uidMapRoot === null ? fsRoot : uidMapRoot
    if (uidMap === null || uidMapRoot !== fsRoot) {
      uidMapRoot = fsRoot
      uidMap = new Map()
      const passwd = readText(path.join(fsRoot, 'etc/passwd'))
      if (passwd) {
        for (const line of passwd.split('\n')) {
          const parts = line.split(':')
          if (parts.length >= 3 && parts[0]) uidMap.set(parts[2], parts[0])
        }
      }
    }
    return uidMap.get(String(uid)) || String(uid)
  }

  // -----------------------------------------------------------------------
  // v0.2.1 host metric readers — all from the resolved host roots, never os.*
  // -----------------------------------------------------------------------

  /** Host load average from <procRoot>/loadavg (or getloadavg on macOS/Windows). */
  function readLoadavg() {
    if (isWindows) return [0, 0, 0]
    if (isDarwin) return os.loadavg()
    const t = readText(path.join(procRoot, 'loadavg'))
    if (!t) return null
    const p = t.trim().split(/\s+/)
    return [Number(p[0]), Number(p[1]), Number(p[2])]
  }

  /** Host uptime (seconds, float) from <procRoot>/uptime (or kern.boottime on macOS). */
  function readUptimeSeconds() {
    if (isWindows) return os.uptime()
    if (isDarwin) return os.uptime()
    const t = readText(path.join(procRoot, 'uptime'))
    if (!t) return null
    const v = parseFloat(t.trim().split(/\s+/)[0])
    return Number.isFinite(v) ? v : null
  }

  /** Host CPU info from <procRoot>/cpuinfo (logical + physical cores). */
  function readCpuInfo() {
    if (isWindows) {
      const s = windowsProvider.system() || {}
      const cpus = os.cpus()
      return { logical: Number(s.NumberOfLogicalProcessors) || cpus.length || 1, physical: Number(s.NumberOfCores) || null, model: s.Name || (cpus[0] && cpus[0].model) || null, clockMhz: Number(s.MaxClockSpeed) || (cpus[0] && cpus[0].speed) || null }
    }
    if (isDarwin) {
      const c = darwinProvider.cpuInfo()
      return { logical: c.logical || os.cpus().length || 1, physical: c.physical, model: c.model, clockMhz: c.clockMhz }
    }
    return parseCpuInfo(readText(path.join(procRoot, 'cpuinfo')))
  }

  /** Host kernel release from <procRoot>/sys/kernel/osrelease. */
  function readKernelRelease() {
    if (isWindows) return os.release()
    if (isDarwin) return os.release()
    const t = readText(path.join(procRoot, 'sys/kernel/osrelease'))
    return t ? t.trim() : null
  }

  /** Host OS pretty name from <fsRoot>/etc/os-release (sw_vers on macOS). */
  function readOsRelease() {
    if (isWindows) return os.type() + ' ' + os.release()
    if (isDarwin) return darwinProvider.osName()
    const t = readText(path.join(fsRoot, 'etc/os-release'))
    if (!t) return null
    const kv = {}
    for (const line of t.split('\n')) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
      if (!m) continue
      let v = m[2].trim()
      if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') v = v.slice(1, -1)
      kv[m[1]] = v
    }
    return kv.PRETTY_NAME || (kv.NAME ? kv.NAME + (kv.VERSION ? ' ' + kv.VERSION : '') : null)
  }

  // ---- Host CPU: logical count scales CPU%; physical cores for display ----
  const cpuInfo = readCpuInfo()
  const numCores = cpuInfo.logical || os.cpus().length || 1

  /** Parse the aggregate "cpu  ..." line of /proc/stat into idle/total jiffies. */
  function parseCpuAggregate(line) {
    const nums = line.trim().split(/\s+/).slice(1).map(Number)
    const idle = (nums[3] || 0) + (nums[4] || 0)
    const total = (nums[0] || 0) + (nums[1] || 0) + (nums[2] || 0) + idle + (nums[5] || 0) + (nums[6] || 0) + (nums[7] || 0)
    return { idle, total }
  }

  function readCpuAggregate() {
    if (isWindows || isDarwin) {
      const times = os.cpus().map((c) => c.times)
      return { idle: times.reduce((n, t) => n + t.idle, 0), total: times.reduce((n, t) => n + t.user + t.nice + t.sys + t.idle + t.irq, 0) }
    }
    const stat = readText(path.join(procRoot, 'stat'))
    if (!stat) return null
    const line = stat.split('\n').find((l) => l.startsWith('cpu '))
    return line ? parseCpuAggregate(line) : null
  }

  function readMemInfoKb() {
    if (isWindows) return {}
    if (isDarwin) {
      // Map the native memory snapshot onto the meminfo keys the rest of the
      // collector (and memoryDetail) already understands, in KiB.
      const m = darwinProvider.memory()
      const kb = (b) => Math.round(b / 1024)
      return {
        MemTotal: kb(m.total),
        MemAvailable: kb(m.available),
        MemFree: kb(m.free),
        Buffers: kb(m.wired),
        Cached: kb(m.cached),
        ...(darwinProvider.swap() ? { SwapTotal: kb(darwinProvider.swap().total), SwapFree: kb(darwinProvider.swap().free) } : {}),
      }
    }
    const text = readText(path.join(procRoot, 'meminfo'))
    const out = {}
    if (!text) return out
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Za-z_]+):\s+(\d+)\s*kB/)
      if (m) out[m[1]] = Number(m[2])
    }
    return out
  }

  /** Snapshot /proc/net/dev -> { iface: { rx, tx } } in bytes. */
  function readNetDev(text) {
    if (text == null) text = readText(path.join(procRoot, 'net/dev'))
    const out = {}
    if (!text) return out
    for (const line of text.split('\n').slice(2)) {
      const m = line.trim().match(/^([^:]+):\s+(.+)$/)
      if (!m) continue
      const nums = m[2].trim().split(/\s+/).map(Number)
      if (nums.length >= 9) out[m[1]] = { rx: nums[0] || 0, tx: nums[8] || 0 }
    }
    return out
  }

  /** Read the interface name of the default IPv4 route from /proc/net/route. */
  function readDefaultRouteIface(text) {
    if (text == null) text = readText(path.join(procRoot, 'net/route'))
    if (!text) return null
    let best = null
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 11) continue
      if (parts[1] !== '00000000') continue
      const metric = Number(parts[6]) || 0
      if (best === null || metric < best.metric) best = { iface: parts[0], metric }
    }
    return best ? best.iface : null
  }

  // /proc/net/route stores addresses in little-endian hex; convert to a
  // canonical 32-bit integer (network byte order) for subnet matching.
  function routeHexToInt(hex) {
    const v = parseInt(hex, 16) >>> 0
    return ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >> 8) & 0xff00) | ((v >> 24) & 0xff)
  }
  function ipv4ToInt(s) {
    const p = s.split('.').map(Number)
    return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0)
  }

  /**
   * Local IPv4 addresses from /proc/net/fib_trie (the "|-- <addr>" line
   * immediately followed by "/32 host LOCAL"). No interface name is present
   * in the trie, so we map each address to an interface via the connected
   * subnets in /proc/net/route (loopback maps to lo).
   */
  function readInterfaceIpv4Map(trieText, routeText) {
    const map = new Map() // iface -> ip
    const trie = trieText != null ? trieText : readText(path.join(procRoot, 'net/fib_trie'))
    const route = routeText != null ? routeText : readText(path.join(procRoot, 'net/route'))
    if (!trie) return map

    const addrs = new Set()
    const trieLines = trie.split('\n')
    for (let i = 0; i < trieLines.length - 1; i++) {
      const m = trieLines[i].match(/^\s*\|--\s+(\d+\.\d+\.\d+\.\d+)\s*$/)
      if (!m) continue
      if (/^\s*\/32\s+host\s+LOCAL\b/.test(trieLines[i + 1])) addrs.add(m[1])
    }

    const subnets = []
    if (route) {
      for (const line of route.split('\n').slice(1)) {
        const p = line.trim().split(/\s+/)
        if (p.length < 11) continue
        if (parseInt(p[2], 16) !== 0) continue // not connected (gateway present)
        const dest = parseInt(p[1], 16)
        if (dest === 0) continue // default route
        subnets.push({ iface: p[0], net: routeHexToInt(p[1]), mask: routeHexToInt(p[7]) })
      }
    }

    for (const addr of addrs) {
      let iface = null
      if (addr.startsWith('127.')) iface = 'lo'
      else {
        const n = ipv4ToInt(addr)
        const hit = subnets.find((s) => ((n & s.mask) >>> 0) === ((s.net & s.mask) >>> 0))
        iface = hit ? hit.iface : null
      }
      if (iface && !map.has(iface)) map.set(iface, addr)
    }
    return map
  }

  /** Compress a 32-hex IPv6 address to RFC-ish notation (:: compression). */
  function formatIpv6(hex) {
    const g = []
    for (let i = 0; i < 8; i++) g.push(hex.slice(i * 4, i * 4 + 4).replace(/^0+(?=.)/, ''))
    let bestStart = -1
    let bestLen = 0
    for (let i = 0; i < 8;) {
      if (g[i] !== '0') { i++; continue }
      let j = i
      while (j < 8 && g[j] === '0') j++
      if (j - i > bestLen) { bestLen = j - i; bestStart = i }
      i = j
    }
    if (bestLen >= 2) {
      const left = g.slice(0, bestStart).join(':')
      const right = g.slice(bestStart + bestLen).join(':')
      return (left ? left + ':' : '') + '::' + (right ? ':' + right : '')
    }
    return g.join(':')
  }

  /** IPv6 addresses per interface from /proc/net/if_inet6 (skip link-local/loopback). */
  function readInterfaceIpv6Map(text) {
    const map = new Map() // iface -> ip
    if (text == null) text = readText(path.join(procRoot, 'net/if_inet6'))
    if (!text) return map
    for (const line of text.split('\n')) {
      const p = line.trim().split(/\s+/)
      if (p.length < 6) continue
      const scope = parseInt(p[3], 16)
      // 0x10 host/loopback, 0x20 link-local, 0x80 compat — skip.
      if (scope === 0x10 || scope === 0x20 || scope === 0x80) continue
      const iface = p[5]
      if (!iface || map.has(iface)) continue
      map.set(iface, formatIpv6(p[0]))
    }
    return map
  }

  const VIRTUAL_IFACE_RE = /^(lo|lo0|docker\d*|br-|bridge\d*|veth|virbr\d*|tailscale\d*|tun\d*|tap\d*|wg\d*|flannel|cali|kube-|cni\d*|vxlan|nflx|utun\d*|gif\d*|stf\d*|anpi\d*|awdl\d*|llw\d*|ap\d*|nan\d*|p2p\d*|ipsec\d*|vmenet\d*)/
  function isVirtualIface(name) { return VIRTUAL_IFACE_RE.test(name) }

  // null = not enough samples yet (unknown), never a fake zero.
  function cpuUsage() {
    const s = readCpuAggregate()
    if (!s) return null
    if (cpuPrev) {
      const dTotal = s.total - cpuPrev.total
      const dIdle = s.idle - cpuPrev.idle
      cpuPrev = s
      if (dTotal <= 0) return 0
      return Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100))
    }
    cpuPrev = s
    return null
  }

  function memory() {
    const mi = readMemInfoKb()
    const total = mi.MemTotal ? mi.MemTotal * 1024 : os.totalmem()
    const available = mi.MemAvailable !== undefined ? mi.MemAvailable * 1024 : os.freemem()
    const used = total - available
    return { used, total, usage: total > 0 ? (used / total) * 100 : 0 }
  }

  /** Per-core utilisation from <procRoot>/stat; null until a second sample exists. */
  function perCoreCpu() {
    if (isWindows) return null
    if (isDarwin) {
      // node:os per-core times use the same counter shape as /proc/stat.
      const prev = perCpuPrev
      const next = new Map()
      const perCpu = darwinProvider.perCoreTimes().map((c) => {
        next.set(c.index, { total: c.total, idle: c.idle })
        const before = prev ? prev.get(c.index) : null
        const pct = before ? cpuPercent(before, c) : null
        return { index: c.index, usage: pct == null ? null : round1(pct) }
      })
      perCpuPrev = next
      return { perCpu, procsRunning: null, procsBlocked: null }
    }
    const parsed = parseProcStatCpus(readText(path.join(procRoot, 'stat')))
    if (!parsed.cpus.length) return null
    const prev = perCpuPrev
    const next = new Map()
    const perCpu = parsed.cpus.map((c) => {
      next.set(c.index, { total: c.total, idle: c.idle })
      const before = prev ? prev.get(c.index) : null
      const pct = before ? cpuPercent(before, c) : null
      return { index: c.index, usage: pct == null ? null : round1(pct) }
    })
    perCpuPrev = next
    return { perCpu, procsRunning: parsed.procsRunning, procsBlocked: parsed.procsBlocked }
  }

  /** Whole-disk IO rates from <procRoot>/diskstats; null when unavailable. */
  function diskIo() {
    // Windows has no per-disk counters here; macOS iostat reports a combined
    // throughput (no read/write split), so the honest value is "unknown".
    if (isWindows || isDarwin) return null
    const text = readText(path.join(procRoot, 'diskstats'))
    if (text == null) return null
    const now = Date.now()
    const devices = parseDiskstats(text)
    const prev = diskIoPrev
    diskIoPrev = { t: now, devices }
    const list = [...devices.entries()].map(([name, cur]) => {
      const before = prev ? prev.devices.get(name) : null
      const dt = prev ? (now - prev.t) / 1000 : 0
      return {
        name,
        readBytesPerSec: before ? rateBetween(before.readBytes, cur.readBytes, dt) : null,
        writeBytesPerSec: before ? rateBetween(before.writeBytes, cur.writeBytes, dt) : null,
      }
    })
    const sum = (k) => list.reduce((a, d) => a + (d[k] == null ? 0 : d[k]), 0)
    const known = list.some((d) => d.readBytesPerSec != null)
    return {
      readBytesPerSec: known ? sum('readBytesPerSec') : null,
      writeBytesPerSec: known ? sum('writeBytesPerSec') : null,
      devices: list,
    }
  }

  /** Thermal zones from <sysRoot>/class/thermal; empty when none are readable. */
  function temperatures() {
    if (isWindows || isDarwin || !sysRoot) return []
    const dir = path.join(sysRoot, 'class/thermal')
    let entries = []
    try { entries = fs.readdirSync(dir).filter((n) => /^thermal_zone\d+$/.test(n)).sort() } catch { return [] }
    const readings = entries.map((zone) => {
      const type = readText(path.join(dir, zone, 'type'))
      const temp = readText(path.join(dir, zone, 'temp'))
      return { type: type ? type.trim() : zone, milliCelsius: temp == null ? NaN : Number(temp.trim()) }
    })
    return normalizeThermal(readings)
  }

  /** Swap and memory breakdown in bytes from meminfo; null fields when unknown. */
  function memoryDetail() {
    const mi = readMemInfoKb()
    const kb = (k) => (mi[k] === undefined ? null : mi[k] * 1024)
    const swapTotal = kb('SwapTotal')
    const swapFree = kb('SwapFree')
    const swapUsed = swapTotal != null && swapFree != null ? swapTotal - swapFree : null
    return {
      swap: swapTotal == null ? null : {
        total: swapTotal,
        used: swapUsed,
        usage: swapTotal > 0 ? round1((swapUsed / swapTotal) * 100) : 0,
      },
      memoryBreakdown: {
        free: kb('MemFree'),
        buffers: kb('Buffers'),
        cached: kb('Cached'),
        available: kb('MemAvailable'),
      },
    }
  }

  /** Runnable/total task counts from loadavg (threadCount = total scheduling entities). */
  function taskCounts() {
    if (isWindows) return { threadCount: null, runnableCount: null }
    if (isDarwin) return darwinProvider.taskCounts()
    const t = parseLoadavgTasks(readText(path.join(procRoot, 'loadavg')))
    return { threadCount: t.total, runnableCount: t.running }
  }

  /**
   * Network interfaces for platforms without /proc/net: Windows (addresses
   * only, no counters) and macOS (netstat byte counters + default route).
   */
  function nativeNetwork() {
    if (isWindows) {
      const list = []
      for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
        const address = (addresses || []).find((a) => !a.internal && a.family === 'IPv4') || (addresses || []).find((a) => !a.internal)
        if (address) list.push({ name, ip: address.address, rxBytesPerSec: null, txBytesPerSec: null, virtual: false, primary: list.length === 0 })
      }
      return { primary: list[0] ? list[0].name : null, interfaces: list }
    }
    // macOS: diff netstat -ibn cumulative byte counters.
    const sample = darwinProvider.network()
    const counters = sample.counters || {}
    const wallNow = Date.now()
    const now = netPrev ? Math.max(wallNow, netPrev.ts + 1) : wallNow
    let rates = {}
    if (netPrev) {
      const dt = (now - netPrev.ts) / 1000
      if (dt > 0) {
        for (const name of Object.keys(counters)) {
          const p = netPrev.data[name]
          if (!p) continue
          rates[name] = {
            rx: Math.max(0, (counters[name].rx - p.rx) / dt),
            tx: Math.max(0, (counters[name].tx - p.tx) / dt),
          }
        }
      }
    }
    netPrev = { data: counters, ts: now, host: true }

    const addresses = os.networkInterfaces()
    const list = []
    for (const name of Object.keys(counters)) {
      const addrs = addresses[name] || []
      const v4 = addrs.find((a) => a.family === 'IPv4' && !a.internal)
      const v6 = addrs.find((a) => a.family === 'IPv6' && !a.internal)
      const r = rates[name]
      list.push({
        name,
        ip: (v4 && v4.address) || (v6 && v6.address) || null,
        rxBytesPerSec: r ? round1(r.rx) : null,
        txBytesPerSec: r ? round1(r.tx) : null,
        virtual: isVirtualIface(name),
        primary: false,
      })
    }

    // Primary: the default-route interface when it is a real NIC (a VPN utun
    // usually wins the route but has no user-visible throughput); otherwise the
    // busiest physical interface. Never fall back to a virtual one.
    let primary = sample.defaultIface
    if (!primary || !counters[primary] || isVirtualIface(primary) && !/^en\d+$/.test(primary)) {
      const physical = list.filter((i) => !i.virtual)
      const busiest = (physical.length ? physical : list).slice().sort((a, b) =>
        ((b.rxBytesPerSec || 0) + (b.txBytesPerSec || 0)) - ((a.rxBytesPerSec || 0) + (a.txBytesPerSec || 0)))[0]
      primary = busiest ? busiest.name : (list[0] ? list[0].name : null)
    }
    for (const i of list) i.primary = i.name === primary
    if (!list.some((i) => i.primary) && list.length) {
      list[0].primary = true
      primary = list[0].name
    }
    // macOS exposes a large set of dormant interfaces (en1–en8, anpi*, awdl*,
    // bridge*, utun*). Keep the panel readable: the primary interface, plus
    // any physical NIC that has an address or has moved bytes.
    const kept = list.filter((i) =>
      i.primary ||
      (!i.virtual && (i.ip != null || (counters[i.name] && (counters[i.name].rx > 0 || counters[i.name].tx > 0)))))
    return { primary, interfaces: kept }
  }

  function network(hostFiles) {
    if (isWindows || isDarwin) {
      return nativeNetwork()
    }
    const useHost = !!(hostMetrics && hostFiles)
    const sample = readNetDev(useHost ? hostFiles.dev : null)
    // Monotonic millisecond stamp: two polls can land in the same wall-clock
    // millisecond (a client refresh racing the 2 s history sampler). Giving
    // each a strictly increasing timestamp keeps the rate interval at >= 1 ms
    // instead of dropping it and blanking every interface to null for a poll.
    const wallNow = Date.now()
    const now = netPrev ? Math.max(wallNow, netPrev.ts + 1) : wallNow
    // In Host Mount Mode the netns snapshot refreshes on its own cadence; only
    // diff rates against a genuinely new snapshot — a cached one must not zero
    // the counters between refreshes.
    const fresh = !useHost || hostFiles !== lastNetFilesRef
    lastNetFilesRef = useHost ? hostFiles : null
    let rates = lastNetRates
    if (fresh) {
      rates = {}
      // Baseline guard: only diff against a sample from the SAME network
      // namespace — a container-netns fallback must never diff against a host
      // netns snapshot (or vice versa), which would produce bogus rates.
      if (netPrev && netPrev.host === useHost) {
        const dt = (now - netPrev.ts) / 1000
        if (dt > 0) {
          for (const name of Object.keys(sample)) {
            const p = netPrev.data[name]
            if (p) {
              rates[name] = {
                rx: Math.max(0, (sample[name].rx - p.rx) / dt),
                tx: Math.max(0, (sample[name].tx - p.tx) / dt),
              }
            }
          }
        }
      }
      netPrev = { data: sample, ts: now, host: useHost }
      lastNetRates = rates
    }

    let primary = readDefaultRouteIface(useHost ? hostFiles.route : null)
    // Interface source of truth is /proc/net/dev: an interface is listed even
    // when the IP resolution (fib_trie / if_inet6) fails — the IP is an
    // optional attribute, never a reason to drop the interface.
    const ipv4 = readInterfaceIpv4Map(useHost ? hostFiles.trie : null, useHost ? hostFiles.route : null)
    const ipv6 = readInterfaceIpv6Map(useHost ? hostFiles.v6 : null)
    const list = []
    for (const name of Object.keys(sample)) {
      // The host netns contains a swarm of bridge/veth plumbing — keep the
      // panel readable by dropping pure-virtual noise in Host Mount Mode.
      if (useHost && /^(veth|br-|docker\d*|lo)/.test(name)) continue
      const r = rates[name]
      list.push({
        name,
        ip: ipv4.get(name) || ipv6.get(name) || null,
        rxBytesPerSec: r ? round1(r.rx) : null,
        txBytesPerSec: r ? round1(r.tx) : null,
        virtual: isVirtualIface(name),
        primary: name === primary,
      })
    }
    if (!list.some((i) => i.primary) && list.length) {
      const physical = list.find((i) => !i.virtual) || list[0]
      physical.primary = true
      primary = physical.name
    }
    list.sort((a, b) =>
      (b.primary - a.primary) ||
      (Number(a.virtual) - Number(b.virtual)) ||
      a.name.localeCompare(b.name)
    )
    return { primary, interfaces: list }
  }

  // Pseudo / transient filesystems never useful for capacity monitoring.
  const PSEUDO_FS = /^(tmpfs|devtmpfs|squashfs|proc|sysfs|cgroup2?|devpts|mqueue|shm|hugetlbfs|ramfs|securityfs|debugfs|tracefs|pstore|configfs|fusectl|autofs|nsfs|binfmt_misc|bpf)$/

  function disk() {
    if (diskCache && Date.now() - diskCache.ts < DISK_CACHE_MS) return diskCache.value
    if (isWindows) {
      const rows = windowsProvider.disks()
      const mounts = rows.map((d) => {
        const total = Number(d.Size) || 0
        const free = Number(d.FreeSpace) || 0
        const mount = String(d.DeviceID || '')
        return { mount, filesystem: d.FileSystem || 'NTFS', used: Math.max(0, total - free), total, usage: total > 0 ? round1(((total - free) / total) * 100) : 0 }
      }).filter((d) => d.mount && d.total > 0)
      const root = mounts.find((d) => d.mount.toUpperCase() === 'C:') || mounts[0]
      const value = { available: mounts.length > 0, primary: root ? { mount: root.mount, used: root.used, total: root.total, usage: root.usage } : { mount: 'C:', used: 0, total: 0, usage: 0 }, mounts }
      diskCache = { value, ts: Date.now() }
      return value
    }
    if (isDarwin) {
      const mounts = darwinProvider.disks()
      const root = mounts.find((m) => m.mount === '/') || mounts[0]
      const value = {
        available: mounts.length > 0,
        primary: root ? { mount: root.mount, used: root.used, total: root.total, usage: root.usage } : { mount: '/', used: 0, total: 0, usage: 0 },
        mounts,
      }
      diskCache = { value, ts: Date.now() }
      return value
    }
    const empty = { available: false, primary: { mount: '/', used: 0, total: 0, usage: 0 }, mounts: [] }

    const mountsText = readText(path.join(procRoot, 'mounts'))
    if (!mountsText) {
      diskCache = { value: empty, ts: Date.now() }
      return empty
    }

    const mounts = []
    for (const line of mountsText.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 3) continue
      const mount = unescapeMount(parts[1])
      let fstype = parts[2]
      if (PSEUDO_FS.test(fstype)) continue
      // Skip per-container overlay mounts (docker/containerd internals).
      if (fstype === 'overlay' && /(overlay2|containers)/.test(mount)) continue
      let st
      try { st = fs.statfsSync(path.join(fsRoot, mount)) } catch { continue }
      const total = st.blocks * st.bsize
      if (!total) continue
      const used = (st.blocks - st.bfree) * st.bsize
      // In Host Mount Mode the mount table is the container's own — label the
      // filesystem by the real statfs type of the host path instead.
      if (fsRoot !== '/' && procRoot === '/host/proc') fstype = fsTypeName(st.type)
      mounts.push({ mount, filesystem: fstype, used, total, usage: round1((used / total) * 100) })
    }

    // Host Mount Mode: surface the host data volumes that live outside the
    // container's own mount table (e.g. fnOS /vol1) through the read-only root.
    if (fsRoot !== '/' && procRoot === '/host/proc') {
      for (const hp of ['/vol1', '/data', '/workspace']) {
        if (mounts.some((m) => m.mount === hp)) continue
        let st
        try { st = fs.statfsSync(path.join(fsRoot, hp)) } catch { continue }
        const total = st.blocks * st.bsize
        if (!total) continue
        const used = (st.blocks - st.bfree) * st.bsize
        mounts.push({ mount: hp, filesystem: fsTypeName(st.type), used, total, usage: round1((used / total) * 100) })
      }
    }

    // Same filesystem is often mounted at several paths (/, /data, /etc/hosts);
    // dedup by st_dev (device id — reliable in both container and host modes),
    // keeping the shortest mount point (preferring /). Fall back to size when
    // stat is unavailable.
    const byDevice = new Map()
    for (const m of mounts) {
      let dev = null
      try { dev = fs.statSync(path.join(fsRoot, m.mount)).dev } catch { /* fall through to size key */ }
      const key = dev != null ? String(dev) : (m.total + '|' + m.used)
      const prev = byDevice.get(key)
      if (!prev || m.mount === '/' || m.mount.length < prev.mount.length) byDevice.set(key, m)
    }
    const uniq = Array.from(byDevice.values())
    uniq.sort((a, b) =>
      (a.mount === '/' ? -1 : b.mount === '/' ? 1 : 0) || (b.usage - a.usage)
    )
    const root = uniq.find((m) => m.mount === '/') || uniq[0]
    const value = {
      available: uniq.length > 0,
      primary: root ? { mount: root.mount, used: root.used, total: root.total, usage: root.usage } : empty.primary,
      mounts: uniq,
    }
    diskCache = { value, ts: Date.now() }
    return value
  }

  /** Full PID scan: every process with name/user/cpu/mem/rss/ppid/command/elapsed. */
  function scanProcesses() {
    if (isWindows) {
      const total = os.totalmem() || 1
      const now = Date.now()
      return windowsProvider.processes().map((p) => {
        const pid = Number(p.ProcessId) || 0
        const rssBytes = Number(p.WorkingSetSize) || 0
        const created = p.CreationDate ? new Date(String(p.CreationDate)).getTime() : now
        const cpuTime = (Number(p.UserModeTime) || 0) + (Number(p.KernelModeTime) || 0)
        return { pid, ppid: Number(p.ParentProcessId) || 0, name: String(p.Name || 'unknown'), user: 'Windows', cpu: round2(Math.max(0, cpuTime / 10000000 / Math.max(0.001, (now - created) / 1000) * 100)), mem: round2((rssBytes / total) * 100), rssBytes, command: String(p.CommandLine || p.Name || '').slice(0, 400), elapsedSeconds: Math.max(0, Math.round((now - created) / 1000)) }
      }).filter((p) => p.pid > 0)
    }
    if (isDarwin) {
      const total = os.totalmem() || 1
      return darwinProvider.processes().map((p) => ({
        pid: p.pid,
        ppid: p.ppid,
        name: p.name,
        user: p.user,
        cpu: round2(Math.max(0, p.cpu)),
        mem: round2(p.mem || ((p.rssBytes / total) * 100)),
        rssBytes: p.rssBytes,
        command: p.command.length > 400 ? p.command.slice(0, 400) + '…' : p.command,
        elapsedSeconds: p.elapsedSeconds,
      })).filter((p) => p.pid > 0)
    }
    const mi = readMemInfoKb()
    const memTotalKb = mi.MemTotal || 1
    const cpuAgg = readCpuAggregate()

    let pids
    try {
      pids = fs.readdirSync(path.join(procRoot)).filter((n) => /^\d+$/.test(n)).map(Number)
    } catch {
      return []
    }

    const current = new Map()
    const rows = []
    // v0.2.1: process elapsed uses the HOST uptime (host metrics accuracy).
    const bootUptime = readUptimeSeconds() ?? os.uptime()

    for (const pid of pids) {
      const stat = readText(path.join(procRoot, String(pid), 'stat'))
      if (!stat) continue
      const close = stat.lastIndexOf(')')
      const before = stat.slice(0, close + 1)
      const after = stat.slice(close + 2).trim().split(/\s+/)
      const commStart = before.indexOf('(')
      const comm = commStart >= 0 ? before.slice(commStart + 1, before.length - 1) : String(pid)
      // after[] starts at field 3 (state). ppid=f4=>after[1], utime=f14=>after[11],
      // stime=f15=>after[12], starttime=f22=>after[19].
      const ppid = Number(after[1] || 0)
      const utime = Number(after[11] || 0)
      const stime = Number(after[12] || 0)
      const starttime = Number(after[19] || 0)
      const cpuTime = utime + stime

      const status = readText(path.join(procRoot, String(pid), 'status'))
      let uid = 0
      let vmRssKb = 0
      if (status) {
        const uidLine = status.split('\n').find((l) => l.startsWith('Uid:'))
        if (uidLine) uid = Number(uidLine.trim().split(/\s+/)[1] || 0)
        const rssLine = status.split('\n').find((l) => l.startsWith('VmRSS:'))
        if (rssLine) vmRssKb = Number(rssLine.trim().split(/\s+/)[1] || 0)
      }

      let cpu
      const prev = procPrev ? procPrev.get(pid) : null
      if (prev && procTotalCpuPrev && cpuAgg && cpuAgg.total > procTotalCpuPrev.total) {
        const dProc = cpuTime - prev.cpuTime
        const dTotal = cpuAgg.total - procTotalCpuPrev.total
        cpu = dTotal > 0 ? (dProc / dTotal) * numCores * 100 : 0
      } else {
        const elapsed = Math.max(0.001, bootUptime - starttime / CLK_TCK)
        cpu = (cpuTime / CLK_TCK / elapsed) * 100
      }

      let command = ''
      const raw = readText(path.join(procRoot, String(pid), 'cmdline'))
      if (raw) command = raw.replace(/\0/g, ' ').trim()
      if (!command) command = '[' + comm + ']'

      current.set(pid, { cpuTime })
      rows.push({
        pid,
        ppid,
        name: comm,
        user: userName(uid),
        cpu: round2(Math.max(0, cpu)),
        mem: round2((vmRssKb / memTotalKb) * 100),
        rssBytes: vmRssKb * 1024,
        command: command.length > 400 ? command.slice(0, 400) + '…' : command,
        elapsedSeconds: Math.max(0, Math.round(bootUptime - starttime / CLK_TCK)),
      })
    }

    procPrev = current
    procTotalCpuPrev = cpuAgg
    return rows
  }

  function applyProcessQuery(rows, payload) {
    const query = (payload && payload.query ? String(payload.query) : '').trim().toLowerCase()
    const sort = payload && payload.sort && ['cpu', 'mem', 'pid', 'name'].includes(payload.sort) ? payload.sort : 'cpu'
    const order = payload && payload.order === 'asc' ? 'asc' : 'desc'
    const offset = clampInt(payload && payload.offset, 0, 1000000)
    const limit = clampInt(payload && payload.limit, 1, maxProcessLimit)

    let matched = rows
    if (query) {
      matched = rows.filter((r) =>
        (r.name && r.name.toLowerCase().includes(query)) ||
        (r.command && r.command.toLowerCase().includes(query)) ||
        (r.user && r.user.toLowerCase().includes(query)) ||
        String(r.pid).includes(query)
      )
    }

    const dir = order === 'asc' ? 1 : -1
    const sorted = matched.slice().sort((a, b) => {
      if (sort === 'name') return dir * String(a.name).localeCompare(String(b.name))
      return dir * ((a[sort] || 0) - (b[sort] || 0))
    })

    return {
      processes: sorted.slice(offset, offset + limit),
      total: rows.length,
      matched: matched.length,
      offset,
      limit,
      sort,
      order,
      source: hostMetrics ? 'host' : 'container',
    }
  }

  /**
   * Group processes by name+command (aggregate view). Groups are built over
   * the FULL scan (all PIDs), then sorted by aggregated CPU desc and paged —
   * same correctness model as the list view.
   */
  function aggregateProcesses(rows, payload) {
    const query = (payload && payload.query ? String(payload.query) : '').trim().toLowerCase()
    const offset = clampInt(payload && payload.offset, 0, 1000000)
    const limit = clampInt(payload && payload.limit, 1, maxProcessLimit)
    let matched = rows
    if (query) {
      matched = rows.filter((r) =>
        (r.name && r.name.toLowerCase().includes(query)) ||
        (r.command && r.command.toLowerCase().includes(query)) ||
        (r.user && r.user.toLowerCase().includes(query)) ||
        String(r.pid).includes(query)
      )
    }
    const groups = new Map()
    for (const r of matched) {
      const key = r.name + '\u0000' + (r.command || '')
      let g = groups.get(key)
      if (!g) {
        // v0.3: groups carry aggregate details — total RSS and the distinct
        // users running the group (for the expanded aggregate view).
        g = { name: r.name, command: r.command, count: 0, cpu: 0, mem: 0, rssBytes: 0, users: [], pids: [] }
        groups.set(key, g)
      }
      g.count++
      g.cpu += r.cpu
      g.mem += r.mem
      g.rssBytes += r.rssBytes || 0
      if (g.pids.length < 30) g.pids.push(r.pid)
      if (g.users.length < 3 && r.user && g.users.indexOf(r.user) < 0) g.users.push(r.user)
    }
    const list = Array.from(groups.values())
    list.sort((a, b) => b.cpu - a.cpu)
    return {
      groups: list.slice(offset, offset + limit),
      total: rows.length,
      matched: matched.length,
      groupsTotal: list.length,
      aggregate: true,
      offset,
      limit,
      source: hostMetrics ? 'host' : 'container',
    }
  }

  /** Host-side process search/sort/pagination/aggregate (snapshot-cached). */
  function processes(payload = {}) {
    let rows
    if (procScanCache && Date.now() - procScanCache.ts < PROCESS_SCAN_CACHE_MS) {
      rows = procScanCache.value
    } else {
      rows = scanProcesses()
      procScanCache = { value: rows, ts: Date.now() }
    }
    if (payload.aggregate) return aggregateProcesses(rows, payload)
    return applyProcessQuery(rows, payload)
  }

  async function dockerApiBase() {
    if (dockerApiVersion) return dockerApiVersion
    try {
      const v = await dockerGet(dockerSocketPath() || DOCKER_SOCKET, '/version')
      const api = v && (v.ApiVersion || v.MinAPIVersion || '1.41')
      dockerApiVersion = 'v' + String(api).split('.')[0] + '.' + String(api).split('.')[1]
    } catch {
      dockerApiVersion = 'v1.41'
    }
    return dockerApiVersion
  }

  /** Docker daemon summary from GET /info + /version (read-only); never throws. */
  async function dockerInfo() {
    const sock = dockerSocketPath()
    if (!sock) return { available: false, reason: 'no-socket' }
    try {
      const base = await dockerApiBase()
      const [info, version] = await Promise.all([
        dockerGet(sock, '/' + base + '/info'),
        dockerGet(sock, '/' + base + '/version'),
      ])
      return {
        available: true,
        daemon: {
          serverVersion: version.Version || null,
          apiVersion: version.ApiVersion || null,
          operatingSystem: info.OperatingSystem || null,
          kernelVersion: info.KernelVersion || null,
          storageDriver: info.Driver || null,
          containers: info.Containers ?? null,
          running: info.ContainersRunning ?? null,
          paused: info.ContainersPaused ?? null,
          stopped: info.ContainersStopped ?? null,
          images: info.Images ?? null,
          cpus: info.NCPU ?? null,
          memTotal: info.MemTotal ?? null,
        },
      }
    } catch (e) {
      return { available: false, reason: 'error', message: e instanceof Error ? e.message : String(e) }
    }
  }

  /**
   * The Docker Engine socket this platform actually exposes, or null.
   * macOS Docker Desktop publishes ~/.docker/run/docker.sock (and symlinks
   * /var/run/docker.sock only when "Allow the default Docker socket" is on).
   */
  function dockerSocketPath() {
    const candidates = isDarwin && darwinProvider
      ? darwinProvider.dockerSockets()
      : (isWindows ? [] : [DOCKER_SOCKET])
    for (const p of candidates) {
      if (exists(p)) return p
    }
    return null
  }

  function dockerAvailable() {
    return dockerSocketPath() !== null
  }

  async function dockerContainerList() {
    if (dockerListCache && Date.now() - dockerListCache.ts < DOCKER_LIST_CACHE_MS) return dockerListCache.value
    const base = await dockerApiBase()
    const sock = dockerSocketPath() || DOCKER_SOCKET
    const list = (await dockerGet(sock, '/' + base + '/containers/json?all=1'))
      // The host-netns network probe spawns a short-lived read-only container;
      // keep it out of the panel's container list.
      .filter((c) => !(c.Names || []).some((n) => String(n).startsWith('/dsh-netprobe')))

    // v0.3: annotate every container once (state / health / exit code), then
    // derive both the summary and the per-row payload from the same source.
    const annotated = list.map((c) => ({
      raw: c,
      state: c.State || 'unknown',
      health: parseHealth(c.Status),
      exitCode: parseExitCode(c.Status),
    }))
    const count = (fn) => annotated.filter(fn).length
    const summary = {
      total: list.length,
      running: count((a) => a.state === 'running'),
      // stopped and issues are DISJOINT: clean exits vs real problems.
      stopped: count((a) => isStoppedContainer(a.state, a.exitCode)),
      crashed: count((a) => a.state === 'exited' && a.exitCode != null && a.exitCode !== 0),
      paused: count((a) => a.state === 'paused'),
      restarting: count((a) => a.state === 'restarting'),
      dead: count((a) => a.state === 'dead'),
      healthy: count((a) => a.health === 'healthy'),
      unhealthy: count((a) => a.health === 'unhealthy'),
      starting: count((a) => a.health === 'starting'),
      issues: count((a) => isIssueContainer(a.state, a.health, a.exitCode)),
    }
    const value = { available: true, summary, list: annotated.map((a) => a.raw) }
    dockerListCache = { value, ts: Date.now() }
    return value
  }

  async function containerStats(id) {
    const cached = dockerStatsCache.get(id)
    if (cached && Date.now() - cached.ts < DOCKER_STATS_CACHE_MS) return cached.value
    const base = await dockerApiBase()
    if (!/^[0-9a-fA-F]{6,64}$/.test(id)) throw new Error('docker: bad container id')
    const stats = await dockerGet(dockerSocketPath() || DOCKER_SOCKET, '/' + base + '/containers/' + id + '/stats?stream=false')
    dockerStatsCache.set(id, { value: stats, ts: Date.now() })
    return stats
  }

  function parseHealth(status) {
    if (!status) return 'none'
    if (/\(healthy\)/i.test(status)) return 'healthy'
    if (/\(unhealthy\)/i.test(status)) return 'unhealthy'
    if (/(health:\s*starting|\(starting\))/i.test(status)) return 'starting'
    return 'none'
  }

  const EMPTY_DOCKER_SUMMARY = { total: 0, running: 0, stopped: 0, paused: 0, healthy: 0, unhealthy: 0, starting: 0 }

  async function containers(withStats) {
    // v0.2.1: return an explicit status/error instead of an empty/ambiguous
    // result or a thrown exception. The client can show the precise reason.
    if (!dockerAvailable()) {
      return {
        available: false,
        source: 'unavailable',
        error: '未检测到 /var/run/docker.sock',
        summary: EMPTY_DOCKER_SUMMARY,
        containers: [],
      }
    }

    let summary
    let list
    try {
      const r = await dockerContainerList()
      summary = r.summary
      list = r.list
    } catch (e) {
      return {
        available: false,
        source: 'host',
        error: e instanceof Error ? e.message : String(e),
        summary: EMPTY_DOCKER_SUMMARY,
        containers: [],
      }
    }

    let statsById = {}
    const statsErrors = {}
    if (withStats) {
      const running = list.filter((c) => c.State === 'running')
      const results = await mapLimit(running, 4, (c) => containerStats(c.Id))
      for (let i = 0; i < running.length; i++) {
        const r = results[i]
        if (r && r.__error) statsErrors[running[i].Id] = r.__error
        else if (r) statsById[running[i].Id] = r
      }
    }

    const rows = list.map((c) => {
      const id = c.Id
      const name = (c.Names && c.Names[0]) ? c.Names[0].replace(/^\//, '') : id.slice(0, 12)
      const ports = (c.Ports || []).map((p) => ({
        hostIp: p.IP || null,
        hostPort: p.PublicPort != null ? Number(p.PublicPort) : null,
        containerPort: p.PrivatePort != null ? Number(p.PrivatePort) : null,
        protocol: p.Type || 'tcp',
      }))
      const row = {
        id: id.slice(0, 12),
        name,
        image: c.Image || '',
        state: c.State || 'unknown',
        status: c.Status || '',
        health: parseHealth(c.Status),
        exitCode: parseExitCode(c.Status),
        ports,
        cpuUsage: null,
        memoryUsage: null,
        memoryLimit: null,
        memoryUsagePct: null,
        statsError: statsErrors[id] || null,
      }
      const stats = statsById[id]
      if (stats) {
        const cpuStats = stats.cpu_stats || {}
        const prevCpu = stats.precpu_stats || {}
        const totalUsage = cpuStats.cpu_usage ? cpuStats.cpu_usage.total_usage : 0
        const prevTotalUsage = prevCpu.cpu_usage ? prevCpu.cpu_usage.total_usage : 0
        const systemUsage = cpuStats.system_cpu_usage || 0
        const prevSystemUsage = prevCpu.system_cpu_usage || 0
        const onlineCpus = (cpuStats.online_cpus || numCores || 1)
        const dCpu = totalUsage - prevTotalUsage
        const dSys = systemUsage - prevSystemUsage
        if (dSys > 0 && dCpu >= 0) row.cpuUsage = round2((dCpu / dSys) * onlineCpus * 100)
        const mem = stats.memory_stats || {}
        const usage = typeof mem.usage === 'number' ? mem.usage : null
        const limit = typeof mem.limit === 'number' ? mem.limit : null
        if (usage !== null) {
          row.memoryUsage = usage
          row.memoryLimit = limit
          row.memoryUsagePct = limit > 0 ? round2((usage / limit) * 100) : null
        }
      }
      return row
    })

    return { available: true, source: 'host', summary, containers: rows }
  }

  /** DSH-process run environment: is the plugin itself in a container? */
  function detectMode() {
    if (isWindows || isDarwin) return 'host'
    if (exists('/.dockerenv')) return 'container'
    const cgroup = readText('/proc/1/cgroup')
    if (cgroup && /(docker|containerd|kubepods|podman|libpod|lxc|nspawn)/i.test(cgroup)) return 'container'
    if (/^[0-9a-f]{12}$/.test(os.hostname())) return 'container'
    return 'host'
  }

  /** Hostname: prefer the host's /etc/hostname in Host Mount Mode. */
  function detectHostname() {
    if (isWindows || isDarwin) return os.hostname()
    if (fsRoot !== '/') {
      const h = readText(path.join(fsRoot, 'etc/hostname'))
      if (h && h.trim()) return h.trim()
    }
    return os.hostname()
  }

  /** Read a mount point's options from the container's own mountinfo. */
  function readMountOptions(mountpoint) {
    const text = readText('/proc/self/mountinfo')
    if (!text) return null
    for (const line of text.split('\n')) {
      const dash = line.indexOf(' - ')
      if (dash < 0) continue
      const left = line.slice(0, dash).split(' ')
      if (left.length < 6) continue
      if (unescapeMount(left[4]) === mountpoint) return left[5]
    }
    return null
  }

  function isReadOnlyMount(mountpoint) {
    const opts = readMountOptions(mountpoint)
    if (opts == null) return null
    return opts.split(',').includes('ro')
  }

  /** Concrete per-item source paths (so the UI can show the REAL origin). */
  function buildSources() {
    if (isWindows) return { platform: 'windows', system: 'node:os + PowerShell/CIM', disks: 'Win32_LogicalDisk', processes: 'Win32_Process', dockerSocket: dockerAvailable() ? DOCKER_SOCKET : null }
    if (isDarwin) {
      return {
        platform: 'darwin',
        system: 'sysctl + vm_stat + sw_vers',
        disks: 'df -k',
        processes: 'ps -A',
        network: 'netstat -ibn + os.networkInterfaces',
        dockerSocket: dockerSocketPath(),
      }
    }
    return {
      procRoot,
      sysRoot,
      fsRoot,
      loadavg: path.join(procRoot, 'loadavg'),
      uptime: path.join(procRoot, 'uptime'),
      cpuinfo: path.join(procRoot, 'cpuinfo'),
      osrelease: path.join(procRoot, 'sys/kernel/osrelease'),
      osRelease: path.join(fsRoot, 'etc/os-release'),
      netDev: path.join(procRoot, 'net/dev'),
      netRoute: path.join(procRoot, 'net/route'),
      fibTrie: path.join(procRoot, 'net/fib_trie'),
      ifInet6: path.join(procRoot, 'net/if_inet6'),
      mounts: path.join(procRoot, 'mounts'),
      mountinfo: path.join(procRoot, 'self/mountinfo'),
      processes: path.join(procRoot, '<pid>/stat'),
      dockerSocket: dockerAvailable() ? DOCKER_SOCKET : null,
    }
  }

  /** Host/container data-consistency self-check. */
  function detectConsistency() {
    const warnings = []
    if (isWindows || isDarwin) return { ok: true, warnings }
    if (hostMetrics) {
      const ro = isReadOnlyMount('/host/proc')
      if (ro === false) warnings.push('宿主机 /proc 未以只读挂载（建议加 :ro）')
      const hostInit = readText(path.join(procRoot, '1/comm'))
      const contInit = readText('/proc/1/comm')
      if (hostInit && contInit && hostInit.trim() === contInit.trim()) {
        warnings.push('宿主 /proc 与容器 PID 命名空间一致（可能已启用 pid:host）')
      }
    }
    const missing = []
    if (!readText(path.join(procRoot, 'loadavg'))) missing.push('loadavg')
    if (!readText(path.join(procRoot, 'uptime'))) missing.push('uptime')
    if (!readText(path.join(procRoot, 'cpuinfo'))) missing.push('cpuinfo')
    if (!readText(path.join(procRoot, 'sys/kernel/osrelease'))) missing.push('osrelease')
    if (fsRoot !== '/' && !readText(path.join(fsRoot, 'etc/os-release'))) missing.push('os-release')
    if (missing.length) warnings.push('数据源缺失：' + missing.join('、'))
    return { ok: warnings.length === 0, warnings }
  }

  function getSources() {
    if (!sourcesCache) sourcesCache = buildSources()
    return sourcesCache
  }
  function getConsistency() {
    if (!consistencyCache) consistencyCache = detectConsistency()
    return consistencyCache
  }

  function detectEnvironment() {
    const mode = detectMode()
    const systemSource = hostMetrics ? 'host' : 'container'
    return {
      mode,
      hostname: detectHostname(),
      systemSource,
      processSource: systemSource,
      dockerSource: dockerAvailable() ? 'host' : 'unavailable',
      consistency: getConsistency(),
      sources: getSources(),
    }
  }

  /**
   * v0.3 meta status细分 + capabilities: fine-grained per-source status and the
   * feature capabilities of this Host (surfaced in the About dialog). The
   * client reads them from the meta endpoint's value payload.
   */
  function metaInfo() {
    const env = detectEnvironment()
    const hostNetNs = hostMetrics && procRoot === '/host/proc'
    return {
      status: {
        mode: env.mode,
        systemSource: env.systemSource,
        processSource: env.processSource,
        dockerSource: env.dockerSource,
        hostMetrics,
        networkProbe: hostNetNs ? (netNsCache && netNsCache.files ? 'host-netns' : 'container-netns') : 'container-netns',
        consistency: env.consistency,
      },
      capabilities: {
        hostMount: hostMetrics,
        dockerSocket: dockerAvailable(),
        hostNetNsProbe: hostNetNs,
        processAggregate: true,
        containerStats: dockerAvailable(),
        // macOS has swap (vm.swapusage) and per-core CPU (node:os times) but no
        // read/write disk counters and no unprivileged thermal sensors.
        swap: !isWindows,
        perCpu: !isWindows,
        diskIo: !isWindows && !isDarwin && exists(path.join(procRoot, 'diskstats')),
        temperature: temperatures().length > 0,
        history: true,
        dockerInfo: dockerAvailable(),
      },
    }
  }

  return {
    metaInfo,
    dockerInfo,
    async overview() {
      const mem = memory()
      const diskInfo = disk()
      const load = readLoadavg() || os.loadavg()
      // Real Host Mount Mode only — unit tests point procRoot at fixtures and
      // must not spawn the netns probe. The snapshot refresh is non-blocking
      // (see netNsSnapshot): the overview poll never waits on docker run.
      const hostNet = hostMetrics && procRoot === '/host/proc' ? netNsSnapshot() : null
      const net = network(hostNet)
      const kernel = readKernelRelease() || os.release()
      const osName = readOsRelease() || (os.type() + ' ' + os.release())
      const uptime = readUptimeSeconds() ?? os.uptime()
      return {
        environment: detectEnvironment(),
        cpuUsage: (u => (u == null ? null : round1(u)))(cpuUsage()),
        cpuCores: numCores,
        physicalCores: cpuInfo.physical,
        cpuModel: cpuInfo.model || 'unknown',
        memoryUsed: mem.used,
        memoryTotal: mem.total,
        memoryUsage: round1(mem.usage),
        diskUsed: diskInfo.primary.used,
        diskTotal: diskInfo.primary.total,
        diskUsage: diskInfo.primary.usage,
        diskAvailable: diskInfo.available,
        disks: diskInfo.mounts,
        load1: load[0],
        load5: load[1],
        load15: load[2],
        uptimeSeconds: Math.round(uptime),
        cpuClockMhz: cpuInfo.clockMhz,
        osName,
        platform: os.platform(),
        arch: os.arch(),
        kernelVersion: kernel,
        network: net,
        ...memoryDetail(),
        ...(perCoreCpu() || { perCpu: null, procsRunning: null, procsBlocked: null }),
        ...taskCounts(),
        diskIo: diskIo(),
        temperatures: temperatures(),
      }
    },
    processes,
    containers,
  }
}
