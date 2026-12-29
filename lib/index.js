/**
 * @zyfgood/dsh-mobile host half.
 *
 * 在 DSH 宿主进程内再起一个只服务手机端的 HTTP(S) 服务：
 *   - 独立端口（默认 35888，绑定 0.0.0.0），不改变桌面 Web GUI 的 127.0.0.1 绑定；
 *   - 访问令牌 + HttpOnly 签名 Cookie，令牌持久化在 ~/.dsh/dsh-mobile/state.json；
 *   - REST 列出/创建会话，SSE 跟随会话事件（含模型流式输出），POST 继续对话/取消；
 *   - 附件上传：原始字节流经 ctx.fileUploads 落账为 receiptId，随 prompt 以 {type:'file'} 内容部分发出；
 *   - 提问作答：拦截 user-questions/request 瀑布事件，当且仅当手机正在跟随该会话时
 *     与桌面 GUI 竞速作答（先给出答案的一方生效），超时转为补答（userQuestions.answer）；
 *   - 桌面 Web GUI 侧注册 /dsh-mobile/status 与 /dsh-mobile/qr.svg（受桌面登录态保护），
 *     供客户端插件显示二维码和访问链接。
 *
 * 会话读写的唯一来源是宿主 ctx.sessionController：list / page / follow / prompt /
 * cancel / create。插件不直接读写 session JSONL，也不改会话内容。
 */
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { readFile, writeFile, mkdir, rename, chmod, stat } from 'node:fs/promises'
import { homedir, networkInterfaces, hostname } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import qrcode from './vendor/qrcode.mjs'

/**
 * defineTool 由宿主内建模块提供（自定义 loader 解析）；离线测试环境解析不到时
 * 退化为透传——defineTool 的语义就是返回定义本身，两种路径等价。
 */
let cachedDefineTool
async function getDefineTool() {
  if (cachedDefineTool !== undefined) return cachedDefineTool
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    cachedDefineTool = typeof mod.defineTool === 'function' ? mod.defineTool : (def) => def
  } catch {
    cachedDefineTool = (def) => def
  }
  return cachedDefineTool
}

/** Plugin identity for cordis.yml rows. */
export const name = '@zyfgood/dsh-mobile'

/** Services required before mounting: the session Remote service. */
export const inject = ['sessionController']

const VERSION = '0.3.0'
const STATE_DIR = join(homedir(), '.dsh', 'dsh-mobile')
const STATE_PATH = join(STATE_DIR, 'state.json')
const WEB_ROOT = new URL('./web/', import.meta.url)
const MAX_BODY_BYTES = 256 * 1024
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_ATTEMPTS = 20
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Sanitize the client-supplied display name for an upload receipt. */
function sanitizeUploadName(raw) {
  if (typeof raw !== 'string') return ''
  const stripped = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()
  return stripped.slice(0, 160)
}

export const Config = Schema.intersect([
  Schema.object({
    enabled: Schema.boolean().default(true).description('启用手机端服务'),
    host: Schema.string().default('0.0.0.0').description('监听地址：0.0.0.0 表示所有网卡，127.0.0.1 表示仅本机'),
    port: Schema.number().min(0).max(65535).default(35888).description('监听端口，0 表示由系统分配'),
    autoPort: Schema.boolean().default(true).description('端口被占用时自动尝试后续端口'),
    publicHost: Schema.string().default('').description('手机访问使用的主机名/IP（留空自动检测局域网 IPv4）'),
    accessToken: Schema.string().default('').description('固定访问令牌（至少 16 字符；留空自动生成并持久化）'),
    tlsCertFile: Schema.string().default('').description('可选的 TLS 证书 PEM 路径'),
    tlsKeyFile: Schema.string().default('').description('可选的 TLS 私钥 PEM 路径'),
    includeSubagents: Schema.boolean().default(false).description('会话列表中包含子代理会话（只读查看）'),
    maxSessions: Schema.number().min(1).max(2000).default(300).description('手机端最多展示的会话数'),
    pageSize: Schema.number().min(10).max(200).default(40).description('每次加载的历史消息数'),
    heartbeatSeconds: Schema.number().min(5).max(60).default(15).description('SSE 心跳间隔（秒）'),
    cookieMaxAgeDays: Schema.number().min(1).max(365).default(30).description('手机登录 Cookie 有效期（天）'),
    defaultCwd: Schema.string().default('').description('新建会话的默认工作目录（留空沿用最近会话）'),
    allowNewSession: Schema.boolean().default(true).description('允许手机端新建会话'),
    desktopPanel: Schema.boolean().default(true).description('在桌面 Web GUI 左下角显示手机访问入口'),
    allowUpload: Schema.boolean().default(true).description('允许手机端上传附件（图片/文件）'),
    maxUploadMb: Schema.number().min(1).max(200).default(24).description('单个附件的大小上限（MB）'),
    answerQuestions: Schema.boolean().default(true).description('手机跟随会话时，允许在手机上直接回答 agent 的提问（与桌面端竞速）'),
  }).description('DSH 手机端设置'),
])

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

/** Best-effort logger that never lets logging break a request. */
/** agent.ctx is an injection proxy; its .root is the host assembly scope. */
function safeCtxRoot(agentCtx) {
  try {
    const root = agentCtx?.root
    if (root && typeof root.on === 'function') return root
  } catch { /* injection proxy may throw */ }
  return undefined
}

function log(ctx, level, message, error) {
  try {
    const logger = ctx?.logger
    if (logger && typeof logger[level] === 'function') logger[level](message, error)
    else if (level === 'error') console.error(message, error ?? '')
    else if (level === 'warn') console.warn(message, error ?? '')
    else console.log(message)
  } catch { /* logging is not part of the contract */ }
}

/** Read one JSON request body with a hard cap. */
async function readJsonBody(req, cap = MAX_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > cap) throw new HttpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, '请求体必须是 JSON 对象')
    }
    return parsed
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'JSON 解析失败')
  }
}

class HttpError extends Error {
  constructor(status, message, code) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

function sendJson(res, status, value) {
  if (res.writableEnded) return
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(body)
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', type)
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(text)
}

function parseCookies(header) {
  const out = {}
  if (typeof header !== 'string' || header === '') return out
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (key !== '') out[key] = value
  }
  return out
}

function safeEqual(left, right) {
  const a = createHash('sha256').update(String(left)).digest()
  const b = createHash('sha256').update(String(right)).digest()
  return timingSafeEqual(a, b)
}

function normalizeHost(value) {
  const host = String(value || '').trim()
  if (host === '' || host === 'localhost') return '127.0.0.1'
  return host
}

function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::' || host === '[::]'
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost'
}

/** LAN IPv4 addresses, best candidates first. */
function lanAddresses() {
  const result = []
  let interfaces
  try { interfaces = networkInterfaces() } catch { return result }
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4' && entry.family !== 4) continue
      const address = String(entry.address || '')
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) continue
      if (address.startsWith('169.254.') || address.startsWith('0.')) continue
      let score = 1
      if (address.startsWith('192.168.')) score = 5
      else if (address.startsWith('10.')) score = 4
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score = 3
      const lower = name.toLowerCase()
      if (/wi-?fi|wlan|ethernet|以太网|无线/.test(lower)) score += 1
      if (/vethernet|virtualbox|vmware|wsl|docker|hyper-v|loopback|tailscale|zerotier/.test(lower)) score -= 3
      result.push({ name, address, score })
    }
  }
  result.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address))
  return result
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** Load the mobile page assets once, at plugin activation. */
async function loadAssets() {
  const readAsset = async (name) => {
    const url = new URL(name, WEB_ROOT)
    return { body: await readFile(url), type: MIME[name.slice(name.lastIndexOf('.'))] ?? 'application/octet-stream' }
  }
  const entries = await Promise.all([
    readAsset('index.html'),
    readAsset('app.js'),
    readAsset('style.css'),
    readAsset('manifest.webmanifest'),
    readAsset('icon.svg'),
    readAsset('icon-180.png'),
    readAsset('icon-512.png'),
  ])
  return new Map([
    ['/', entries[0]],
    ['/index.html', entries[0]],
    ['/app.js', entries[1]],
    ['/style.css', entries[2]],
    ['/manifest.webmanifest', entries[3]],
    ['/icon.svg', entries[4]],
    ['/icon-180.png', entries[5]],
    ['/icon-512.png', entries[6]],
  ])
}

/** Load or create the persistent access token and cookie signing secret. */
async function loadState(ctx, config) {
  let state = undefined
  try {
    const raw = await readFile(STATE_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') state = parsed
  } catch { /* first run or unreadable file */ }

  if (state === undefined) state = {}
  let changed = false

  if (typeof state.cookieSecret !== 'string' || state.cookieSecret.length < 32) {
    state.cookieSecret = randomBytes(32).toString('base64url')
    changed = true
  }

  const configured = typeof config.accessToken === 'string' ? config.accessToken.trim() : ''
  if (configured !== '' && configured.length < 16) {
    throw new Error('dsh-mobile: accessToken 至少需要 16 个字符')
  }
  if (configured !== '') {
    if (state.token !== configured) {
      state.token = configured
      changed = true
    }
  } else if (typeof state.token !== 'string' || state.token.length < 16) {
    state.token = randomBytes(24).toString('base64url')
    changed = true
  }

  if (!Number.isSafeInteger(state.createdAt) || state.createdAt <= 0) {
    state.createdAt = Date.now()
    changed = true
  }

  if (changed) {
    try {
      await mkdir(STATE_DIR, { recursive: true })
      const tmp = join(STATE_DIR, `.state-${process.pid}-${Date.now()}.tmp`)
      await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
      try { await chmod(tmp, 0o600) } catch { /* Windows ACLs are managed by the user profile */ }
      await rename(tmp, STATE_PATH)
    } catch (error) {
      log(ctx, 'error', `[dsh-mobile] 无法保存状态文件 ${STATE_PATH}:`, error)
      throw error
    }
  }
  return state
}

/** One mobile HTTP server plus its session-facing API. */
export class MobileServer {
  constructor(ctx, config, assets, state) {
    this.ctx = ctx
    this.config = config
    this.assets = assets
    this.state = state
    this.server = undefined
    this.actualPort = undefined
    this.secure = false
    this.startError = undefined
    this.streams = new Set()
    this.openQuestions = new Map()
    this.agentListeners = new Map()
    this.agentListenerTasks = new Map()
    this.questionDebug = []
    this.lastLoginAt = 0
    this.listCache = { at: 0, data: undefined, pending: undefined }
    this.qrCache = undefined
    this.loginAttempts = new Map()
    this.tokenHash = createHash('sha256').update(state.token).digest('hex')
    this.cookieFingerprint = this.tokenHash.slice(0, 16)
    this.cookieName = `dsh_mobile_${this.cookieFingerprint.slice(0, 8)}`
    this.origin = undefined
  }

  describe() {
    if (this.server === undefined) return 'not listening'
    return `${this.secure ? 'https' : 'http'}://${this.config.host}:${this.actualPort}`
  }

  /** Start listening; port conflicts optionally roll forward. */
  async start() {
    if (this.config.enabled === false) {
      this.startError = new Error('手机端服务已在配置中禁用')
      return
    }

    const tlsCertFile = String(this.config.tlsCertFile || '').trim()
    const tlsKeyFile = String(this.config.tlsKeyFile || '').trim()
    if (tlsCertFile !== '' || tlsKeyFile !== '') {
      if (tlsCertFile === '' || tlsKeyFile === '') {
        throw new Error('dsh-mobile: tlsCertFile 与 tlsKeyFile 必须同时配置')
      }
      const [cert, key] = await Promise.all([readFile(tlsCertFile), readFile(tlsKeyFile)])
      this.server = createHttpsServer({ cert, key }, (req, res) => { void this.handle(req, res) })
      this.secure = true
    } else {
      this.server = createHttpServer((req, res) => { void this.handle(req, res) })
    }

    this.server.keepAliveTimeout = 70_000
    this.server.headersTimeout = 75_000
    this.server.requestTimeout = 0
    this.server.on('clientError', (error, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') } catch { /* already gone */ }
      log(this.ctx, 'warn', '[dsh-mobile] client error:', error)
    })

    const host = normalizeHost(this.config.host)
    const basePort = Number(this.config.port) || 0
    const candidates = basePort === 0
      ? [0]
      : this.config.autoPort === false
        ? [basePort]
        : Array.from({ length: 11 }, (_, index) => basePort + index)

    let lastError
    for (const port of candidates) {
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            this.server.off('listening', onListening)
            reject(error)
          }
          const onListening = () => {
            this.server.off('error', onError)
            resolve()
          }
          this.server.once('error', onError)
          this.server.once('listening', onListening)
          this.server.listen({ host, port })
        })
        const address = this.server.address()
        this.actualPort = typeof address === 'object' && address !== null ? address.port : basePort
        this.origin = `${this.secure ? 'https' : 'http'}://${formatHostForUrl(host)}:${this.actualPort}`
        return
      } catch (error) {
        lastError = error
        if (error?.code !== 'EADDRINUSE') break
      }
    }
    this.startError = lastError
    throw lastError
  }

  /** Stop the listener and every live SSE stream. */
  async stop() {
    for (const sessionId of [...this.agentListeners.keys()]) this.releaseAgentListener(sessionId)
    for (const stream of [...this.streams]) {
      try { stream.abort.abort() } catch { /* ignore */ }
      try { if (!stream.res.writableEnded) stream.res.end() } catch { /* ignore */ }
    }
    this.streams.clear()
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise((resolve) => {
      let settled = false
      const finish = () => { if (!settled) { settled = true; resolve() } }
      try {
        server.close(finish)
        server.closeAllConnections?.()
      } catch {
        finish()
      }
      setTimeout(finish, 1500).unref?.()
    })
  }

  /** All phone-reachable URLs, best first. */
  urls() {
    const port = this.actualPort
    if (!Number.isSafeInteger(port) || port <= 0) return []
    const scheme = this.secure ? 'https' : 'http'
    const host = normalizeHost(this.config.host)
    const configuredPublic = String(this.config.publicHost || '').trim()
    const entries = []
    const push = (address, label) => {
      if (address === '' || entries.some((entry) => entry.address === address)) return
      const authority = `${formatHostForUrl(address)}:${port}`
      entries.push({
        address,
        label,
        url: `${scheme}://${authority}/`,
        tokenUrl: `${scheme}://${authority}/#token=${encodeURIComponent(this.state.token)}`,
      })
    }
    if (configuredPublic !== '') {
      push(configuredPublic, configuredPublic)
    } else if (isLoopbackHost(host)) {
      push(host, '本机')
    } else {
      for (const item of lanAddresses()) push(item.address, `局域网 · ${item.name}`)
      if (entries.length === 0) push('127.0.0.1', '本机')
    }
    return entries
  }

  /** Status payload for the authenticated desktop panel. */
  status() {
    const urls = this.urls()
    const loopbackOnly = isLoopbackHost(normalizeHost(this.config.host))
    return {
      ok: this.startError === undefined,
      enabled: this.config.enabled !== false,
      running: this.server !== undefined && this.server.listening === true,
      version: VERSION,
      host: this.config.host,
      port: this.actualPort ?? null,
      secure: this.secure,
      urls,
      tokenUrl: urls[0]?.tokenUrl ?? null,
      qrPath: '/dsh-mobile/qr.svg',
      panel: this.config.desktopPanel !== false,
      allowNewSession: this.config.allowNewSession !== false,
      defaultCwd: this.config.defaultCwd || '',
      includeSubagents: this.config.includeSubagents === true,
      clients: this.streams.size,
      lastLoginAt: this.lastLoginAt > 0 ? this.lastLoginAt : null,
      loopbackOnly,
      error: this.startError === undefined ? null : String(this.startError?.message ?? this.startError),
      note: loopbackOnly
        ? '当前 host 只绑定了本机回环地址，手机无法访问；请把插件配置的 host 改为 0.0.0.0。'
        : '手机与电脑需在同一局域网。首次使用若手机打不开，请在 Windows 防火墙中允许 DeepSeek Harness / Node 的入站连接。',
    }
  }

  /** Render the access QR as an SVG (generated only for authenticated callers). */
  qrSvg() {
    const tokenUrl = this.status().tokenUrl
    if (typeof tokenUrl !== 'string' || tokenUrl === '') return undefined
    if (this.qrCache?.url === tokenUrl) return this.qrCache.svg
    const qr = qrcode(0, 'M')
    qr.addData(tokenUrl)
    qr.make()
    const count = qr.getModuleCount()
    const margin = 4
    const scale = 8
    const size = (count + margin * 2) * scale
    let path = ''
    for (let row = 0; row < count; row += 1) {
      for (let column = 0; column < count; column += 1) {
        if (!qr.isDark(row, column)) continue
        path += `M${(column + margin) * scale} ${(row + margin) * scale}h${scale}v${scale}h${-scale}z`
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="260" height="260" shape-rendering="crispEdges" role="img" aria-label="DSH 手机端访问二维码"><rect width="100%" height="100%" fill="#ffffff"/><path d="${path}" fill="#111827"/></svg>`
    this.qrCache = { url: tokenUrl, svg }
    return svg
  }

  /** Whether a request carries a valid signed browser cookie. */
  isAuthenticated(req) {
    const cookies = parseCookies(req.headers.cookie)
    const value = cookies[this.cookieName]
    if (typeof value !== 'string' || value === '') return false
    const index = value.lastIndexOf('.')
    if (index <= 0) return false
    const body = value.slice(0, index)
    const signature = value.slice(index + 1)
    const expected = createHmac('sha256', this.state.cookieSecret).update(body).digest()
    let given
    try { given = Buffer.from(signature, 'base64url') } catch { return false }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false
    let payload
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return false }
    if (payload === null || typeof payload !== 'object') return false
    if (payload.v !== 1 || payload.fp !== this.cookieFingerprint) return false
    if (!Number.isSafeInteger(payload.exp) || payload.exp < Date.now()) return false
    return true
  }

  cookieValue() {
    const payload = {
      v: 1,
      fp: this.cookieFingerprint,
      iat: Date.now(),
      exp: Date.now() + Math.max(1, this.config.cookieMaxAgeDays) * 24 * 60 * 60 * 1000,
    }
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const signature = createHmac('sha256', this.state.cookieSecret).update(body).digest('base64url')
    return `${body}.${signature}`
  }

  cookieHeader() {
    const maxAge = Math.max(1, this.config.cookieMaxAgeDays) * 24 * 60 * 60
    return `${this.cookieName}=${this.cookieValue()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${this.secure ? '; Secure' : ''}`
  }

  clearCookieHeader() {
    return `${this.cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.secure ? '; Secure' : ''}`
  }

  /** Reject cross-site browser writes even though SameSite=Strict already covers the cookie. */
  originAllowed(req) {
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site === 'cross-site') return false
    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin === '') return true
    try {
      const parsed = new URL(origin)
      const host = req.headers.host
      return typeof host === 'string' && parsed.host === host
    } catch {
      return false
    }
  }

  rateLimited(req) {
    const key = req.socket?.remoteAddress ?? 'unknown'
    const now = Date.now()
    const current = this.loginAttempts.get(key)
    if (current === undefined || current.resetAt < now) {
      this.loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
      if (this.loginAttempts.size > 2000) {
        for (const [candidate, record] of this.loginAttempts) {
          if (record.resetAt < now) this.loginAttempts.delete(candidate)
        }
      }
      return false
    }
    current.count += 1
    return current.count > LOGIN_MAX_ATTEMPTS
  }

  /** Invalidate the short-lived session-list cache. */
  invalidateList() {
    this.listCache.at = 0
    this.listCache.data = undefined
  }

  /** Read and normalize all visible sessions. */
  async listSessions() {
    const now = Date.now()
    if (this.listCache.data !== undefined && now - this.listCache.at < 3000) return this.listCache.data
    if (this.listCache.pending !== undefined) return this.listCache.pending
    this.listCache.pending = (async () => {
      let result
      try {
        result = await this.ctx.sessionController.list({}, AbortSignal.timeout(120_000))
      } catch (error) {
        throw new HttpError(502, `读取会话列表失败：${error?.message ?? String(error)}`, 'session-list-failed')
      }
      const items = Array.isArray(result?.items) ? result.items : []
      const rows = []
      for (const item of items) {
        if (item === null || typeof item !== 'object') continue
        if (item.origin === 'subagent' && this.config.includeSubagents !== true) continue
        rows.push(this.mapRow(item))
        if (rows.length >= this.config.maxSessions) break
      }
      this.listCache.data = rows
      this.listCache.at = Date.now()
      return rows
    })().finally(() => { this.listCache.pending = undefined })
    return this.listCache.pending
  }

  mapRow(item) {
    const values = item.projections?.values ?? {}
    const rawTitle = values.title
    const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : null
    const rawTodos = values.todos
    const todos = Array.isArray(rawTodos)
      ? rawTodos
        .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.content === 'string')
        .slice(0, 20)
        .map((entry) => ({ content: entry.content, status: entry.status ?? 'pending' }))
      : null
    return {
      id: String(item.sessionId),
      title,
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
      running: item.running === true,
      agentAvailable: item.agentAvailable === true,
      blank: item.blank === true,
      cwd: typeof item.cwd === 'string' ? item.cwd : (typeof values.workingDirectory === 'string' ? values.workingDirectory : null),
      origin: typeof item.origin === 'string' ? item.origin : null,
      parentSessionId: typeof item.parentSessionId === 'string' ? item.parentSessionId : null,
      formatStatus: typeof item.formatStatus === 'string' ? item.formatStatus : null,
      agentPreset: typeof values.agentPreset === 'string' ? values.agentPreset : null,
      todos,
    }
  }

  async findSession(id) {
    const rows = await this.listSessions()
    return rows.find((row) => row.id === id)
  }

  /** Resolve the durable address a session row needs for follow/page. */
  async addressFor(id) {
    const row = await this.findSession(id)
    if (row?.origin === 'subagent' && typeof row.parentSessionId === 'string') {
      return { kind: 'subagent', parentSessionId: row.parentSessionId, childSessionId: id, mode: 'unknown' }
    }
    return { kind: 'session', sessionId: id }
  }

  async recentCwd() {
    try {
      const rows = await this.listSessions()
      const row = rows.find((candidate) => typeof candidate.cwd === 'string' && candidate.cwd !== '')
      return row?.cwd
    } catch { return undefined }
  }

  /** 宿主的工作区登记表（分组账本的唯一真源）；旧宿主没有这项服务时返回 undefined。 */
  workspaceRegistry() {
    try {
      const registry = typeof this.ctx.get === 'function' ? this.ctx.get('workspaceRegistry') : undefined
      return registry ?? undefined
    } catch { return undefined }
  }

  /**
   * 把新建的会话登记进 cwd 对应的工作区。
   * 桌面端侧边栏的分组只认工作区账本（workspace.json 里有序的 sessionIds），
   * 绝不从会话 cwd 派生；session.create 传 cwd 时宿主不会 attachSession，
   * 于是手机上新建的会话会一直停在「未分组」。这里补上官方登记入口：
   * 按路径解析工作区 → attachSession（宿主会再校验会话 header.cwd 是否与
   * 工作区路径规范化后一致）。目录尚无对应工作区时保持未分组，不擅自建组。
   */
  async attachToWorkspace(sessionId, cwd) {
    const registry = this.workspaceRegistry()
    if (registry === undefined || typeof registry.resolveByPath !== 'function') {
      log(this.ctx, 'warn', '[dsh-mobile] 宿主未提供 workspaceRegistry，本会话将停留在「未分组」')
      return 'no-registry'
    }
    try {
      const workspace = await registry.resolveByPath(cwd)
      if (workspace === undefined) {
        log(this.ctx, 'info', `[dsh-mobile] ${cwd} 还没有对应工作区，会话 ${sessionId} 保持未分组`)
        return 'no-workspace'
      }
      await workspace.attachSession(sessionId)
      log(this.ctx, 'info', `[dsh-mobile] 会话 ${sessionId} 已归入工作区 ${cwd}`)
      return 'attached'
    } catch (error) {
      log(this.ctx, 'warn', `[dsh-mobile] 会话 ${sessionId} 归入工作区失败（不影响使用）：${String(error?.message ?? error)}`, error)
      return 'failed'
    }
  }

  /** HTTP entry point. */
  async handle(req, res) {
    const started = Date.now()
    try {
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      res.setHeader('x-frame-options', 'DENY')
      if (this.secure) res.setHeader('strict-transport-security', 'max-age=86400')

      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : 'localhost'
      const url = new URL(req.url ?? '/', `http://${hostHeader}`)
      const pathname = decodeURIComponentSafe(url.pathname)

      if (pathname === '/api/health') {
        sendJson(res, 200, { ok: true, version: VERSION, service: 'dsh-mobile' })
        return
      }
      if (pathname === '/api/me') {
        const authenticated = this.isAuthenticated(req)
        sendJson(res, 200, {
          ok: true,
          authenticated,
          version: VERSION,
          host: hostname(),
          allowNewSession: this.config.allowNewSession !== false,
          defaultCwd: this.config.defaultCwd || '',
        })
        return
      }
      if (pathname === '/api/login' && req.method === 'POST') {
        await this.handleLogin(req, res)
        return
      }
      if (pathname === '/api/logout' && req.method === 'POST') {
        res.setHeader('set-cookie', this.clearCookieHeader())
        sendJson(res, 200, { ok: true })
        return
      }

      if (pathname.startsWith('/api/')) {
        if (!this.isAuthenticated(req)) {
          sendJson(res, 401, { ok: false, error: '未登录或登录已过期', code: 'unauthorized' })
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD' && !this.originAllowed(req)) {
          sendJson(res, 403, { ok: false, error: '跨站请求被拒绝', code: 'bad-origin' })
          return
        }
        await this.handleApi(req, res, url, pathname)
        return
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pathname === '/favicon.ico') {
          res.statusCode = 204
          res.end()
          return
        }
        const key = pathname === '' ? '/' : pathname
        const asset = this.assets.get(key)
        if (asset === undefined) {
          sendText(res, 404, 'Not found')
          return
        }
        res.statusCode = 200
        res.setHeader('content-type', asset.type)
        res.setHeader('cache-control', 'no-cache')
        res.setHeader('x-content-type-options', 'nosniff')
        if (asset.type.startsWith('text/html')) {
          res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        }
        if (req.method === 'HEAD') {
          res.setHeader('content-length', String(asset.body.length))
          res.end()
          return
        }
        res.end(asset.body)
        return
      }

      sendJson(res, 405, { ok: false, error: 'method not allowed' })
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (status >= 500) log(this.ctx, 'error', `[dsh-mobile] ${req.method} ${req.url} failed (${Date.now() - started}ms):`, error)
      if (res.headersSent) {
        try { res.end() } catch { /* ignore */ }
        return
      }
      const payload = {
        ok: false,
        error: error instanceof HttpError ? error.message : '服务器内部错误',
        ...(error?.code === undefined ? {} : { code: error.code }),
      }
      if (!(error instanceof HttpError)) payload.detail = String(error?.message ?? error)
      sendJson(res, status, payload)
    }
  }

  async handleLogin(req, res) {
    if (this.rateLimited(req)) {
      res.setHeader('retry-after', '900')
      sendJson(res, 429, { ok: false, error: '尝试次数过多，请稍后再试', code: 'rate-limited' })
      return
    }
    if (!this.originAllowed(req)) {
      sendJson(res, 403, { ok: false, error: '跨站请求被拒绝', code: 'bad-origin' })
      return
    }
    let body
    try { body = await readJsonBody(req, 16 * 1024) } catch (error) {
      sendJson(res, error.status ?? 400, { ok: false, error: error.message })
      return
    }
    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (token === '' || !safeEqual(token, this.state.token)) {
      sendJson(res, 401, { ok: false, error: '访问码不正确', code: 'invalid-token' })
      return
    }
    const key = req.socket?.remoteAddress
    if (key !== undefined) this.loginAttempts.delete(key)
    this.lastLoginAt = Date.now()
    res.setHeader('set-cookie', this.cookieHeader())
    sendJson(res, 200, { ok: true, authenticated: true })
  }

  async handleApi(req, res, url, pathname) {
    if (pathname === '/api/questions-debug') {
      sendJson(res, 200, { ok: true, attempts: this.questionDebug, open: [...this.openQuestions.keys()] })
      return
    }
    // 工作区清单：某目录是不是工作区，只有这份账本说了算（桌面端分组也只读它）。
    if (pathname === '/api/workspaces' && req.method === 'GET') {
      const registry = this.workspaceRegistry()
      if (registry === undefined || typeof registry.list !== 'function') {
        sendJson(res, 400, { ok: false, error: '当前宿主不支持工作区查询', code: 'workspace-unavailable' })
        return
      }
      const items = registry.list().map((item) => ({
        id: String(item?.id ?? ''),
        path: String(item?.path ?? ''),
        title: typeof item?.title === 'string' ? item.title : '',
        sessionCount: Array.isArray(item?.sessionIds) ? item.sessionIds.length : 0,
      }))
      sendJson(res, 200, { ok: true, items })
      return
    }
    if (pathname === '/api/sessions') {
      if (req.method === 'GET') {
        const rows = await this.listSessions()
        sendJson(res, 200, { ok: true, items: rows, now: Date.now() })
        return
      }
      if (req.method === 'POST') {
        if (this.config.allowNewSession === false) {
          sendJson(res, 403, { ok: false, error: '当前配置不允许新建会话', code: 'new-session-disabled' })
          return
        }
        const body = await readJsonBody(req)
        const requested = typeof body.cwd === 'string' ? body.cwd.trim() : ''
        const cwd = requested !== ''
          ? requested
          : (this.config.defaultCwd || await this.recentCwd() || process.cwd())
        let info
        try { info = await stat(cwd) } catch { info = undefined }
        if (info === undefined || !info.isDirectory()) {
          sendJson(res, 400, { ok: false, error: `目录不存在或不是文件夹：${cwd}`, code: 'bad-cwd' })
          return
        }
        let created
        let shadow = true
        try {
          // 手机新建的会话挂 agent 级 shadow 版 ask_user_question：提问实时直达
          // 手机（宿主内建工具会先被桌面远程桥接占住，插件够不着那条链）。
          created = await this.ctx.sessionController.create({ cwd, setup: this.buildMobileAgentSetup() })
        } catch (error) {
          try {
            created = await this.ctx.sessionController.create({ cwd })
            shadow = false
            log(this.ctx, 'warn', `[dsh-mobile] 带 setup 创建失败（${String(error?.message ?? error)}），本会话提问走补答模式`)
          } catch (error2) {
            sendJson(res, 400, { ok: false, error: String(error2?.message ?? error2), code: error2?.code ?? 'create-failed' })
            return
          }
        }
        // 建完立刻登记进工作区，否则桌面端侧边栏会把它列到「未分组」下。
        await this.attachToWorkspace(String(created.sessionId), cwd)
        this.invalidateList()
        sendJson(res, 200, { ok: true, sessionId: String(created.sessionId), cwd, questionMode: shadow ? 'live' : 'continued' })
        return
      }
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }

    const match = /^\/api\/sessions\/([^/]+)(?:\/(stream|page|prompt|cancel|upload|questions|answer|attach))?$/.exec(pathname)
    if (match === null) {
      sendJson(res, 404, { ok: false, error: 'not found' })
      return
    }
    const sessionId = match[1]
    if (sessionId === '') {
      sendJson(res, 400, { ok: false, error: '缺少会话 ID' })
      return
    }
    const action = match[2]

    if (action === undefined && req.method === 'GET') {
      const row = await this.findSession(sessionId)
      if (row === undefined) {
        sendJson(res, 404, { ok: false, error: '会话不存在', code: 'session/not-found' })
        return
      }
      sendJson(res, 200, { ok: true, session: row })
      return
    }

    if (action === 'stream' && req.method === 'GET') {
      await this.handleStream(req, res, sessionId)
      return
    }

    if (action === 'page' && req.method === 'GET') {
      const through = url.searchParams.get('throughSeq')
      const throughSeq = through === null ? undefined : Number(through)
      if (!Number.isSafeInteger(throughSeq) || throughSeq < -1) {
        sendJson(res, 400, { ok: false, error: 'throughSeq 必须是 >= -1 的整数', code: 'bad-request' })
        return
      }
      const beforeRaw = url.searchParams.get('beforeSeq')
      const beforeSeq = beforeRaw === null ? undefined : Number(beforeRaw)
      if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0)) {
        sendJson(res, 400, { ok: false, error: 'beforeSeq 必须是非负整数', code: 'bad-request' })
        return
      }
      const maxRaw = Number(url.searchParams.get('maxMessages') ?? this.config.pageSize)
      const maxMessages = Number.isSafeInteger(maxRaw) ? Math.min(200, Math.max(10, maxRaw)) : this.config.pageSize
      try {
        const address = await this.addressFor(sessionId)
        const page = await this.ctx.sessionController.page({
          address,
          throughSeq,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          maxMessages,
        }, AbortSignal.timeout(120_000))
        sendJson(res, 200, { ok: true, ...page })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error), code: error?.code ?? 'page-failed' })
      }
      return
    }

    if (action === 'prompt' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      const rawAttachments = body.attachments === undefined ? [] : body.attachments
      if (!Array.isArray(rawAttachments) || rawAttachments.length > 8) {
        sendJson(res, 400, { ok: false, error: 'attachments 必须是最多 8 项的数组', code: 'bad-attachments' })
        return
      }
      const receiptIds = []
      for (const item of rawAttachments) {
        if (typeof item !== 'string' || item.length < 4 || item.length > 128 || /[\s\u0000-\u001f]/.test(item)) {
          sendJson(res, 400, { ok: false, error: 'attachment 收据格式不正确', code: 'bad-attachments' })
          return
        }
        receiptIds.push(item)
      }
      if (text === '' && receiptIds.length === 0) {
        sendJson(res, 400, { ok: false, error: '消息不能为空', code: 'empty-prompt' })
        return
      }
      if (text.length > 32_768) {
        sendJson(res, 400, { ok: false, error: '消息过长（上限 32k 字符）', code: 'prompt-too-long' })
        return
      }
      const row = await this.findSession(sessionId)
      if (row?.origin === 'subagent') {
        sendJson(res, 400, { ok: false, error: '暂不支持从手机端直接向子代理会话发送消息', code: 'subagent-not-writable' })
        return
      }
      const requestId = randomUUID()
      try {
        const result = await this.ctx.sessionController.prompt({
          requestId,
          sessionId,
          mode: body.mode === 'steer' ? 'steer' : 'queue',
          content: [
            ...receiptIds.map((receiptId) => ({ type: 'file', receiptId })),
            ...(text === '' ? [] : [{ type: 'text', text }]),
          ],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        }, AbortSignal.timeout(120_000))
        this.invalidateList()
        sendJson(res, 200, { ok: true, accepted: result?.accepted === true, requestId })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error), code: error?.code ?? 'prompt-failed' })
      }
      return
    }

    if (action === 'cancel' && req.method === 'POST') {
      try {
        const result = this.ctx.sessionController.cancel({ sessionId })
        this.invalidateList()
        sendJson(res, 200, { ok: true, accepted: result?.accepted === true })
      } catch (error) {
        sendJson(res, 409, { ok: false, error: String(error?.message ?? error), code: error?.code ?? 'cancel-failed' })
      }
      return
    }

    if (action === 'upload' && req.method === 'POST') {
      if (this.config.allowUpload === false) {
        sendJson(res, 403, { ok: false, error: '当前配置不允许手机端上传附件', code: 'upload-disabled' })
        return
      }
      const fileUploads = this.ctx.get('fileUploads')
      if (fileUploads === undefined) {
        sendJson(res, 400, { ok: false, error: '当前宿主没有附件上传服务', code: 'upload-unavailable' })
        return
      }
      const row = await this.findSession(sessionId)
      if (row?.origin === 'subagent') {
        sendJson(res, 400, { ok: false, error: '子代理会话不接受附件', code: 'subagent-not-writable' })
        return
      }
      const uploadName = sanitizeUploadName(url.searchParams.get('name'))
      const mime = String(url.searchParams.get('mime') ?? '').toLowerCase()
      const capMb = Math.min(200, Math.max(1, Number(this.config.maxUploadMb) || 24))
      const capBytes = capMb * 1024 * 1024
      const declared = Number(req.headers['content-length'] ?? '0')
      if (Number.isSafeInteger(declared) && declared > capBytes) {
        sendJson(res, 413, { ok: false, error: `附件超过上限 ${capMb} MB`, code: 'upload-too-large' })
        return
      }
      let consumed = false
      let size = 0
      const cappedStream = () => (async function* source() {
        for await (const chunk of req) {
          consumed = true
          size += chunk.length
          if (size > capBytes) throw new HttpError(413, `附件超过上限 ${capMb} MB`)
          yield chunk
        }
      })()
      const uploadSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(600_000) : undefined
      try {
        let receiptId
        if (IMAGE_MIME.has(mime) && typeof fileUploads.uploadImageStream === 'function') {
          try {
            const staged = await fileUploads.uploadImageStream({
              sessionId,
              data: cappedStream(),
              mediaType: mime,
              ...(uploadName === '' ? {} : { name: uploadName }),
              ...(uploadSignal === undefined ? {} : { signal: uploadSignal }),
            })
            receiptId = String(staged?.receiptId ?? '')
          } catch (error) {
            // 只有请求体尚未被消费（类型即被拒）时才允许回退为普通文件上传。
            if (consumed) throw error
          }
        }
        if (receiptId === undefined) {
          const staged = await fileUploads.uploadStream({
            sessionId,
            data: cappedStream(),
            ...(uploadName === '' ? {} : { name: uploadName }),
            ...(uploadSignal === undefined ? {} : { signal: uploadSignal }),
          })
          receiptId = String(staged?.receiptId ?? '')
        }
        if (receiptId === '') throw new HttpError(502, '上传未返回收据', 'upload-failed')
        sendJson(res, 200, { ok: true, receiptId, size, image: mime, name: uploadName })
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 400
        sendJson(res, status, {
          ok: false,
          error: String(error?.message ?? error),
          ...(error?.code === undefined ? {} : { code: String(error.code) }),
        })
      }
      return
    }

    if (action === 'questions' && req.method === 'GET') {
      const questions = []
      for (const entry of this.openQuestions.values()) {
        if (entry.sessionId !== sessionId) continue
        questions.push({ callId: entry.callId, state: 'open', questions: entry.questions })
      }
      try {
        const projection = await this.ctx.sessionController.projections({ sessionId }, AbortSignal.timeout(20_000))
        const view = projection?.values?.userQuestions
        if (Array.isArray(view?.active)) {
          for (const item of view.active) {
            if (item?.state !== 'continued' || typeof item.callId !== 'string') continue
            if (questions.some((question) => question.callId === item.callId)) continue
            questions.push({
              callId: item.callId,
              state: 'continued',
              questions: Array.isArray(item.questions) ? item.questions : [],
            })
          }
        }
      } catch { /* 投影不可用时只返回仍在等待的回答 */ }
      sendJson(res, 200, { ok: true, questions })
      return
    }

    if (action === 'answer' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const callId = typeof body.callId === 'string' ? body.callId.trim() : ''
      const rawAnswers = Array.isArray(body.answers) ? body.answers : []
      if (callId === '' || callId.length > 128 || rawAnswers.length === 0 || rawAnswers.length > 16) {
        sendJson(res, 400, { ok: false, error: '回答格式不正确', code: 'bad-answer' })
        return
      }
      const answers = []
      for (const item of rawAnswers) {
        const id = typeof item?.id === 'string' ? item.id.trim() : ''
        if (id === '' || id.length > 200) {
          sendJson(res, 400, { ok: false, error: '回答缺少问题 id', code: 'bad-answer' })
          return
        }
        const selected = (Array.isArray(item?.selected) ? item.selected : [])
          .filter((option) => typeof option === 'string' && option.trim() !== '')
          .slice(0, 16)
          .map((option) => option.slice(0, 500))
        const answerItem = { id, selected }
        const custom = typeof item?.custom === 'string' && item.custom.trim() !== ''
          ? item.custom.slice(0, 4000)
          : undefined
        if (custom !== undefined) answerItem.custom = custom
        answers.push(answerItem)
      }
      const answer = { answers }
      const entry = this.openQuestions.get(`${sessionId}|${callId}`)
      if (entry !== undefined && !entry.terminal) {
        entry.resolve(answer)
        sendJson(res, 200, { ok: true, mode: 'open' })
        return
      }
      const userQuestions = this.ctx.get('userQuestions')
      if (userQuestions === undefined) {
        sendJson(res, 400, { ok: false, error: '当前宿主不支持问题作答', code: 'questions-unavailable' })
        return
      }
      const row = await this.findSession(sessionId)
      if (row?.origin === 'subagent') {
        sendJson(res, 400, { ok: false, error: '子代理会话的问题请在桌面端处理', code: 'subagent-not-writable' })
        return
      }
      const resolveAgent = this.ctx.sessionController.resolveAgent
      if (typeof resolveAgent !== 'function') {
        sendJson(res, 400, { ok: false, error: '当前宿主不支持恢复会话后补答', code: 'resume-unavailable' })
        return
      }
      let found
      try {
        found = await resolveAgent.call(this.ctx.sessionController, sessionId)
      } catch (error) {
        sendJson(res, 409, { ok: false, error: String(error?.message ?? error), code: error?.code ?? 'resume-failed' })
        return
      }
      const agent = found?.agent
      if (agent === undefined) {
        sendJson(res, 409, {
          ok: false,
          error: String(found?.error?.message ?? found?.error ?? '会话无法恢复'),
          code: found?.error?.code ?? 'resume-failed',
        })
        return
      }
      try {
        const stillContinued = await userQuestions.answer(agent, callId, answer)
        sendJson(res, 200, { ok: true, mode: 'continued', closed: stillContinued !== true })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error), code: error?.code ?? 'answer-failed' })
      }
      return
    }

    // 把一条已存在的会话补登进它工作目录对应的工作区：历史遗留的「未分组」
    // 会话用这个入口归位（分组真源是工作区账本，桌面端不会按 cwd 自动归组，
    // 一次性引导也早已跑完）。校验交给宿主 attachSession，不擅自建工作区。
    if (action === 'attach' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}))
      const requested = typeof body.cwd === 'string' ? body.cwd.trim() : ''
      const cwd = requested !== '' ? requested : (await this.findSession(sessionId))?.cwd
      if (typeof cwd !== 'string' || cwd === '') {
        sendJson(res, 400, { ok: false, error: `无法确定会话 ${sessionId} 的工作目录，请在请求体里带上 cwd`, code: 'bad-cwd' })
        return
      }
      const result = await this.attachToWorkspace(sessionId, cwd)
      if (result === 'no-registry') {
        sendJson(res, 400, { ok: false, error: '当前宿主不支持工作区登记', code: 'workspace-unavailable' })
        return
      }
      this.invalidateList()
      sendJson(res, 200, { ok: result === 'attached', sessionId, cwd, result })
      return
    }

    sendJson(res, 405, { ok: false, error: 'method not allowed' })
  }

  /** Open one follow stream and relay it as SSE. */
  async handleStream(req, res, sessionId) {
    const address = await this.addressFor(sessionId)
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-store, no-transform')
    res.setHeader('connection', 'keep-alive')
    res.setHeader('x-accel-buffering', 'no')
    res.flushHeaders?.()
    res.write(': connected\n\n')

    const abort = new AbortController()
    const stream = { res, abort, sessionId }
    this.streams.add(stream)
    void this.attachAgentListener(sessionId).catch(() => { /* best effort */ })
    let heartbeat
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      this.streams.delete(stream)
      if (!abort.signal.aborted) abort.abort()
      this.onWatchersGone(sessionId)
      try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
    }
    // Do not listen on req 'close' here: Node emits it when the request body is
    // complete, which for a long-lived SSE GET would abort the stream at once.
    req.on('aborted', cleanup)
    res.on('close', cleanup)
    heartbeat = setInterval(() => {
      if (res.writableEnded) { cleanup(); return }
      try { res.write(': ping\n\n') } catch { cleanup() }
    }, Math.max(5, this.config.heartbeatSeconds) * 1000)
    heartbeat.unref?.()

    try {
      const iterator = this.ctx.sessionController.follow({
        address,
        assistantStream: true,
        maxMessages: this.config.pageSize,
        turnWindow: {
          minMessages: Math.min(20, this.config.pageSize),
          minTurns: 1,
        },
      }, abort.signal)
      for await (const frame of iterator) {
        if (abort.signal.aborted) break
        if (frame === null || typeof frame !== 'object') continue
        if (frame.type === 'snapshot') {
          await this.writeSse(res, abort.signal, 'snapshot', frame)
        } else if (frame.type === 'event') {
          await this.writeSse(res, abort.signal, 'record', frame.event, frame.event?.seq)
        } else if (frame.type === 'assistant-stream') {
          await this.writeSse(res, abort.signal, 'assistant', frame.frame)
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        await this.writeSse(res, abort.signal, 'error', {
          ok: false,
          error: String(error?.message ?? error),
          ...(error?.code === undefined ? {} : { code: error.code }),
        })
      }
    } finally {
      cleanup()
    }
  }

  /** Write one SSE frame, honoring backpressure and disconnects. */
  writeSse(res, signal, event, data, id) {
    if (res.writableEnded || signal.aborted) return Promise.resolve(false)
    let payload = ''
    if (id !== undefined && id !== null) payload += `id: ${String(id)}\n`
    payload += `event: ${event}\n`
    payload += `data: ${JSON.stringify(data)}\n\n`
    if (res.write(payload)) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        res.off('drain', onDrain)
        res.off('close', onClose)
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onDrain = () => finish(true)
      const onClose = () => finish(false)
      const onAbort = () => finish(false)
      res.once('drain', onDrain)
      res.once('close', onClose)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /* ── question relay ───────────────────────────────────────────────── */

  /**
   * Agent 级 shadow 版 ask_user_question 的执行体：把问题以 question SSE 帧直发
   * 正在跟随该会话的手机，等待 POST /answer 作答；回合取消（signal abort）或
   * 手机断线（onWatchersGone）都会释放等待，不会把 agent 回合挂死。
   */
  mobileAsk(agentId, questions, signal) {
    const sessionId = typeof agentId === 'string' && agentId !== '' ? agentId : undefined
    if (sessionId === undefined) {
      return Promise.reject(Object.assign(new Error('无法定位提问所属会话，请在手机端跟随会话后提问'), { code: 'NO_SESSION' }))
    }
    if (!Array.isArray(questions) || questions.length === 0) {
      return Promise.reject(Object.assign(new Error('ask_user_question requires at least one question'), { code: 'EMPTY_QUESTIONS' }))
    }
    if (signal?.aborted === true) {
      return Promise.reject(Object.assign(new Error('ask_user_question was aborted before the user answered'), { code: 'ASK_ABORTED' }))
    }
    const callId = `mob-${randomUUID()}`
    const key = `${sessionId}|${callId}`
    return new Promise((resolve, reject) => {
      const entry = {
        downstream: 'failed',
        terminal: false,
        onAbort: undefined,
        resolve: (answer) => {
          if (entry.terminal) return
          entry.terminal = true
          this.openQuestions.delete(key)
          this.pushToWatchers(sessionId, 'question-closed', { callId, sessionId, by: 'phone' })
          resolve(answer)
        },
        reject: (error) => {
          if (entry.terminal) return
          entry.terminal = true
          if (entry.onAbort !== undefined) {
            try { signal?.removeEventListener('abort', entry.onAbort) } catch { /* ignore */ }
          }
          this.openQuestions.delete(key)
          this.pushToWatchers(sessionId, 'question-closed', { callId, sessionId, by: 'gone' })
          reject(error)
        },
      }
      const onAbort = () => entry.reject(Object.assign(new Error('ask_user_question was aborted before the user answered'), { code: 'ASK_ABORTED' }))
      if (signal !== undefined) {
        entry.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.openQuestions.set(key, entry)
      this.pushToWatchers(sessionId, 'question', { callId, sessionId, questions, timed: false, source: 'mobile' })
      log(this.ctx, 'info', `[dsh-mobile] shadow 提问已发往手机：${sessionId} / ${callId}`)
    })
  }

  /** 手机新建会话的 agent setup：注册手机端版 ask_user_question（agent 级覆盖全局）。 */
  buildMobileAgentSetup() {
    return async (agentCtx) => {
      try {
        const tools = agentCtx?.get?.('tools')
        if (tools === undefined || typeof tools.register !== 'function') {
          log(this.ctx, 'warn', '[dsh-mobile] agent 上下文无 tools 服务，该会话提问将走补答模式')
          return
        }
        const defineTool = await getDefineTool()
        tools.register(defineTool({
          name: 'ask_user_question',
          description: 'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. An answer item with empty selected and no custom means the user skipped that question: continue without it, do not ask it again, do not treat the skip as permission. Send one or more questions, each with a stable id echoed in the answer.（手机版：问题实时推送到正在跟随本会话的手机，用户在手机上作答）',
          parameters: {
            questions: {
              type: 'array',
              required: true,
              description: 'Questions to ask the user before continuing.',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  id: { type: 'string', required: true, description: 'Stable id for this question; echoed in the answer.' },
                  question: { type: 'string', required: true, description: 'The specific question to ask the user.' },
                  header: { type: 'string', description: 'Optional short heading for the question.' },
                  options: {
                    type: 'array',
                    description: 'Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.',
                    items: { type: 'string' },
                  },
                  multi_select: { type: 'boolean', description: 'Whether the user may select more than one option. Defaults to false.' },
                },
              },
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                answers: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string', required: true },
                      selected: { type: 'array', required: true, items: { type: 'string' } },
                      custom: { type: 'string' },
                    },
                  },
                },
              },
            },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: (args, exec) => this.mobileAsk(exec?.agent?.id, args?.questions, exec?.signal),
        }))
      } catch (error) {
        log(this.ctx, 'warn', '[dsh-mobile] 注册手机版提问工具失败，该会话提问将走补答模式:', error)
      }
    }
  }

  /** Streams currently following one session. */
  watchersOf(sessionId) {
    const out = []
    for (const stream of this.streams) {
      if (stream.sessionId === sessionId) out.push(stream)
    }
    return out
  }

  /** Best-effort push of one SSE frame to every phone following a session. */
  pushToWatchers(sessionId, event, data) {
    for (const stream of this.watchersOf(sessionId)) {
      try {
        void Promise.resolve(this.writeSse(stream.res, stream.abort.signal, event, data)).catch(() => { /* ignore */ })
      } catch { /* ignore */ }
    }
  }

  /** Release intercepted questions whose only remaining answerer (the phone) left. */
  onWatchersGone(sessionId) {
    for (const [key, entry] of this.openQuestions) {
      if (!key.startsWith(`${sessionId}|`)) continue
      if (!entry.terminal && entry.downstream === 'failed') entry.reject(new Error('手机端已断开，未收到回答'))
    }
    if (this.watchersOf(sessionId).length === 0) void this.releaseAgentListener(sessionId)
  }

  /** Best-effort session identity of a live agent. */
  sessionIdOf(agent) {
    const session = agent?.session
    const id = session?.id ?? session?.header?.id
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  /**
   * Subscribe to host ask_user_question requests. A request is only intercepted
   * while a phone actively follows the owning session; otherwise it flows to the
   * desktop answerers untouched.
   *
   * Two registration seams are used because user plugins sit outside the agent
   * scope chain: the plain plugin-context listener (kept for hosts that bubble
   * the event upward) plus an agent-scoped listener attached to the live root
   * agent's own context while a phone follows the session.
   * @returns disposer.
   */
  startQuestionListener() {
    if (typeof this.ctx.on !== 'function') return () => {}
    const mark = (reason, extra) => {
      this.questionDebug.push({ at: new Date().toISOString(), reason, ...(extra ?? {}) })
      if (this.questionDebug.length > 60) this.questionDebug.shift()
    }
    mark('listener-registered')
    const off = this.ctx.on('user-questions/request', this.questionHandler(mark))
    mark('listener-attached')
    return () => {
      off()
    }
  }

  /** Cordis waterfall listener shared by both registration seams. */
  questionHandler(mark) {
    return (request, next) => {
      mark?.('handler-entered', {
        keys: Object.keys(request ?? {}).join(','),
        questionCount: Array.isArray(request?.questions) ? request.questions.length : -1,
      })
      let handled
      try {
        handled = this.tryInterceptQuestion(request, next)
      } catch (error) {
        mark?.('handler-error', { error: String(error?.message ?? error) })
        log(this.ctx, 'warn', '[dsh-mobile] 提问拦截失败，回退到桌面端处理:', error)
      }
      return handled === undefined ? next() : handled
    }
  }

  /**
   * While a phone follows a session, hold an agent-scoped listener on the live
   * root agent so its ask_user_question waterfall reaches the phone. Best-effort
   * and idempotent: sessions without a loaded agent simply keep the continued
   * (after-timeout) answering path.
   */
  async attachAgentListener(sessionId) {
    if (this.config.answerQuestions === false) return
    if (this.agentListeners.has(sessionId)) return
    const task = (async () => {
      try {
        const resolveAgent = this.ctx.sessionController.resolveAgent
        if (typeof resolveAgent !== 'function') return
        const resolved = await resolveAgent.call(this.ctx.sessionController, sessionId)
        const agent = resolved?.agent
        const agentCtx = agent?.ctx
        if (!agent || typeof agentCtx?.on !== 'function') {
          this.questionDebug.push({ at: new Date().toISOString(), reason: 'agent-listener-skipped', sessionId, why: agent ? 'no agent.ctx.on' : (resolved?.error ?? 'no agent') })
          if (this.questionDebug.length > 60) this.questionDebug.shift()
          return
        }
        if (this.config.answerQuestions === false) return
        // agent.ctx is an injection proxy: events do not dispatch at its scope.
        // Its root context is the host assembly scope where the question
        // waterfall actually runs (same vantage as the api-remotes bridge).
        const hostCtx = safeCtxRoot(agentCtx) ?? agentCtx
        const off = hostCtx.on('user-questions/request', this.questionHandler())
        if (this.agentListeners.has(sessionId)) {
          try { off() } catch { /* ignore */ }
          return
        }
        this.agentListeners.set(sessionId, { off })
        this.questionDebug.push({ at: new Date().toISOString(), reason: 'agent-listener-attached', sessionId, viaRoot: hostCtx !== agentCtx })
        if (this.questionDebug.length > 60) this.questionDebug.shift()
        if (this.config.debugProbe !== false) {
          try {
            const safe = (fn) => { try { return fn() } catch { return 'throws' } }
            const shape = { hasOn: typeof hostCtx.on, hasWaterfall: typeof hostCtx.waterfall, isRoot: safe(() => hostCtx === agentCtx ? 'no' : 'yes') }
            this.questionDebug.push({ at: new Date().toISOString(), reason: 'host-ctx-shape', sessionId, ...shape })
            if (typeof hostCtx.waterfall === 'function') {
              const outcome = await Promise.race([
                hostCtx.waterfall('user-questions/request', { questions: [], wait: {} }, async () => 'chain-end'),
                new Promise((resolve) => setTimeout(() => resolve('probe-timeout'), 3000)),
              ])
              this.questionDebug.push({ at: new Date().toISOString(), reason: 'self-dispatch-probe', sessionId, outcome })
            }
          } catch (error) {
            this.questionDebug.push({ at: new Date().toISOString(), reason: 'self-dispatch-probe-failed', sessionId, error: String(error?.message ?? error) })
          }
          if (this.questionDebug.length > 60) this.questionDebug.shift()
        }
      } catch (error) {
        this.questionDebug.push({ at: new Date().toISOString(), reason: 'agent-listener-failed', sessionId, error: String(error?.message ?? error) })
        if (this.questionDebug.length > 60) this.questionDebug.shift()
      } finally {
        this.agentListenerTasks.delete(sessionId)
      }
    })()
    this.agentListenerTasks.set(sessionId, task)
    await task
  }

  /** Drop the agent-scoped listener once no phone follows the session anymore. */
  releaseAgentListener(sessionId) {
    const holder = this.agentListeners.get(sessionId)
    if (holder === undefined) return
    this.agentListeners.delete(sessionId)
    try { holder.off() } catch { /* the agent may already be gone */ }
  }

  /**
   * Race the phone against the rest of the answerer chain (desktop GUI wins if
   * it answers first). Undefined means "not intercepted"; the caller passes through.
   */
  tryInterceptQuestion(request, next) {
    const callId = typeof request?.wait?.callId === 'string' ? request.wait.callId
      : typeof request?.callId === 'string' ? request.callId : undefined
    const sessionId = this.sessionIdOf(request?.agent)
    const watchers = sessionId === undefined ? 0 : this.watchersOf(sessionId).length
    const note = (reason) => {
      const entry = {
        at: new Date().toISOString(),
        reason,
        callId: callId ?? null,
        sessionId: sessionId ?? null,
        watchers,
        keys: Object.keys(request ?? {}).join(','),
        waitKeys: request?.wait === undefined ? null : Object.keys(request.wait).join(','),
      }
      this.questionDebug.push(entry)
      if (this.questionDebug.length > 60) this.questionDebug.shift()
      log(this.ctx, watchers > 0 ? 'warn' : 'debug', `[dsh-mobile] 提问 ${reason}: ${JSON.stringify(entry)}`)
      return undefined
    }
    if (this.config.answerQuestions === false) return note('disabled')
    const questions = Array.isArray(request?.questions) && request.questions.length > 0
      ? request.questions
      : undefined
    if (questions === undefined) return note('no-questions')
    if (callId === undefined) return note('no-callId')
    if (sessionId === undefined) return note('no-sessionId')
    if (watchers === 0) return note('no-watchers')
    const key = `${sessionId}|${callId}`
    if (this.openQuestions.has(key)) return note('duplicate')
    note('intercepted')
    const entry = {
      callId,
      sessionId,
      questions,
      downstream: 'waiting',
      terminal: false,
      resolve: () => {},
      reject: () => {},
    }
    this.openQuestions.set(key, entry)
    this.pushToWatchers(sessionId, 'question', { callId, state: 'open', questions })
    return new Promise((resolve, reject) => {
      const finish = (fn) => {
        if (entry.terminal) return
        entry.terminal = true
        this.openQuestions.delete(key)
        fn()
      }
      entry.resolve = (answer) => finish(() => {
        this.pushToWatchers(sessionId, 'question-closed', { callId, by: 'phone' })
        resolve(answer)
      })
      entry.reject = (error) => finish(() => {
        reject(error)
      })
      const signal = request?.signal
      Promise.resolve().then(() => next()).then(
        (answer) => {
          if (entry.terminal) return
          entry.downstream = 'answered'
          finish(() => {
            this.pushToWatchers(sessionId, 'question-closed', { callId, by: 'other' })
            resolve(answer)
          })
        },
        (error) => {
          if (entry.terminal) return
          entry.downstream = 'failed'
          if (request?.wait?.timed === true) {
            // 倒计时结束：让宿主把问题转成 continued，手机卡片切换为补答模式。
            this.pushToWatchers(sessionId, 'question-expired', { callId })
            finish(() => {
              reject(error)
            })
            return
          }
          if (signal?.aborted === true) {
            // 回合被取消：必须把拒绝传回去，否则整个提问挂死。
            finish(() => {
              reject(error)
            })
            return
          }
          // 无限等待且桌面端无人作答时，继续等手机的答案。
        },
      )
      const onAbort = () => {
        if (entry.terminal) return
        finish(() => {
          reject(signal?.reason instanceof Error ? signal.reason : new Error('提问已取消'))
        })
      }
      if (signal !== undefined && typeof signal.addEventListener === 'function') {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Register the desktop routes for the QR/status panel.
   *
   * DSH >= 0.3 admits every registered route through the host's central
   * `webserver/authorize` gate (loopback/Origin trust + desktop login
   * admission) before this handler runs; unauthenticated callers get the
   * host's own 401 and never reach it. The former per-request
   * `connection.requestRejection` fence was retired in 0.3 — calling it
   * throws, and the swallowed TypeError 403'd every logged-in desktop
   * request, so the panel could never read the status/QR.
   */
  registerDesktopRoutes() {
    const webServer = this.ctx.get('webServer')
    if (webServer === undefined) {
      log(this.ctx, 'warn', '[dsh-mobile] 未检测到 webServer，桌面入口不可用（手机端服务不受影响）')
      return
    }
    this.ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-mobile',
      handler: (req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        const rest = pathname.replace(/^\/dsh-mobile/, '')
        if (rest === '' || rest === '/' || rest === '/status') {
          sendJson(res, 200, this.status())
          return
        }
        if (rest === '/qr.svg') {
          let svg
          try { svg = this.qrSvg() } catch (error) {
            log(this.ctx, 'error', '[dsh-mobile] QR generation failed:', error)
            sendJson(res, 500, { ok: false, error: '二维码生成失败' })
            return
          }
          if (svg === undefined) {
            sendJson(res, 404, { ok: false, error: '没有可用的局域网地址' })
            return
          }
          res.statusCode = 200
          res.setHeader('content-type', 'image/svg+xml; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(svg)
          return
        }
        sendJson(res, 404, { ok: false, error: 'not found' })
      },
    }), 'dsh-mobile: desktop routes')
  }
}

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

/** Plugin body. */
export async function apply(ctx, config) {
  const assets = await loadAssets()
  const state = await loadState(ctx, config)
  const server = new MobileServer(ctx, config, assets, state)

  try {
    await server.start()
    log(ctx, 'info', `[dsh-mobile] listening on ${server.describe()}`)
  } catch (error) {
    server.startError = error
    log(ctx, 'error', '[dsh-mobile] 手机端服务启动失败；桌面入口仍会显示错误信息:', error)
  }

  try {
    server.registerDesktopRoutes()
  } catch (error) {
    log(ctx, 'warn', '[dsh-mobile] 桌面入口注册失败；手机端服务不受影响:', error)
  }

  ctx.effect(() => server.startQuestionListener(), 'dsh-mobile: question relay')

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', (_session, event) => {
      const type = event?.type
      if (type === 'turn/start' || type === 'turn/end' || type === 'user/message' || type === 'session/title') {
        server.invalidateList()
      }
    })
    const offCreated = ctx.on('session/created', () => { server.invalidateList() })
    return async () => {
      offEvent()
      offCreated()
      await server.stop()
    }
  }, 'dsh-mobile: server lifecycle')
}
