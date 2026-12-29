/* 存量补登：把散落在桌面端「未分组」里的历史会话归回它工作目录对应的工作区。
 *
 * 为什么需要它：桌面端侧边栏的分组只认工作区账本（workspace.json 里有序的
 * sessionIds），绝不从会话 cwd 派生；而按目录（cwd）创建的会话宿主不会登记入账本，
 * 一次性引导也早已跑完（只在 registry 首次初始化那天执行）。所以旧会话不会被
 * 自动归组，只能显式 attachSession —— 本脚本就是走插件的
 * POST /api/sessions/:id/attach 让宿主自己校验并登记（幂等，重复跑无副作用）。
 *
 * 前提：DSH 已重启加载本插件新版代码，且手机端服务在运行（桌面端「手机访问」面板
 * 显示运行中；默认端口 35888）。
 *
 * 用法：
 *   node scripts/backfill-ungrouped.mjs                    # 体检：列出候选与将归入的工作区
 *   node scripts/backfill-ungrouped.mjs --apply            # 执行补登
 *   node scripts/backfill-ungrouped.mjs --id=session-xxx --id=... --apply
 *   node scripts/backfill-ungrouped.mjs --port=35888 --token=你的访问码
 *
 * 说明：默认只处理会话列表里的非空会话（空白会话＝没有任何用户消息，多为历史
 * 迁移批量产生的空壳，不该灌进工作区）。列表受 `maxSessions` 限制（默认 300 条，
 * 按更新时间倒序），若目标会话更旧，请用 --id= 显式指定。
 * 若在 cordis.patch.yml 里固定了 accessToken，请用 --token= 传入。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const opt = (name, fallback = '') => {
  const hit = argv.find((item) => item.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}
const ids = argv.filter((item) => item.startsWith('--id=')).map((item) => item.slice(5))
const apply = argv.includes('--apply')
const basePort = Number(opt('port', '35888')) || 35888

/** 与宿主 realpathNormalize 后的口径对齐：斜杠统一、去尾分隔符、Windows 大小写不敏感。 */
const normalize = (value) => String(value ?? '').trim().replace(/[\\/]+/g, '\\').replace(/\\{2,}$/g, '').toLowerCase()

function readStateToken() {
  const configured = opt('token', '')
  if (configured !== '') return configured
  try {
    return String(JSON.parse(readFileSync(join(homedir(), '.dsh', 'dsh-mobile', 'state.json'), 'utf8')).token ?? '')
  } catch {
    return ''
  }
}

async function probe(base) {
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2500) })
    return res.ok
  } catch {
    return false
  }
}

async function discover() {
  const candidates = [basePort, ...Array.from({ length: 9 }, (_, index) => basePort + index + 1)]
  for (const port of candidates) {
    if (await probe(`http://127.0.0.1:${port}`)) return `http://127.0.0.1:${port}`
  }
  throw new Error(`没找到手机端服务（试过 ${candidates[0]}~${candidates[candidates.length - 1]}）。`
    + '请确认 DSH 已重启、手机端服务在跑（桌面端「手机访问」面板），或用 --port= 指定端口。')
}

const base = await discover()
const token = readStateToken()
let cookie = ''

const api = async (pathname, options = {}) => {
  const res = await fetch(`${base}${pathname}`, {
    method: options.method ?? 'GET',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    headers: {
      'content-type': 'application/json',
      ...(cookie === '' ? {} : { cookie }),
      ...(options.headers ?? {}),
    },
    signal: AbortSignal.timeout(options.timeout ?? 60000),
  })
  const setCookie = res.headers.get('set-cookie')
  if (setCookie !== null && setCookie !== '') cookie = setCookie.split(';')[0]
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

const login = await api('/api/login', { method: 'POST', body: { token } })
if (login.status === 401) {
  throw new Error('访问码不对（401）。若在 cordis.patch.yml 里固定了 accessToken，请用 --token= 传入。')
}
if (login.status !== 200) throw new Error(`登录失败：HTTP ${login.status} ${JSON.stringify(login.json)}`)

const [workspacesRes, sessionsRes] = await Promise.all([api('/api/workspaces'), api('/api/sessions')])
if (workspacesRes.status !== 200) throw new Error(`读取工作区失败：HTTP ${workspacesRes.status} ${JSON.stringify(workspacesRes.json)}`)
if (sessionsRes.status !== 200) throw new Error(`读取会话列表失败：HTTP ${sessionsRes.status} ${JSON.stringify(sessionsRes.json)}`)

const workspaces = workspacesRes.json?.items ?? []
const sessions = sessionsRes.json?.items ?? []
console.log(`服务 ${base}：工作区 ${workspaces.length} 个，会话列表 ${sessions.length} 条`)
for (const workspace of workspaces) {
  console.log(`  · ${workspace.title || workspace.path}  ← ${workspace.path}（已登记 ${workspace.sessionCount} 条）`)
}

const rows = ids.length > 0
  ? ids.map((id) => sessions.find((row) => row.id === id) ?? { id, cwd: null, title: null, blank: false })
  : sessions.filter((row) => row.origin !== 'subagent' && row.blank !== true && typeof row.cwd === 'string' && row.cwd !== '')

const width = rows.reduce((max, row) => Math.max(max, String(row.id).length), 0)
let attached = 0
let skipped = 0
let failed = 0
for (const row of rows) {
  const target = workspaces.find((workspace) => normalize(workspace.path) === normalize(row.cwd))
  const title = String(row.title ?? '(无标题)').slice(0, 28)
  if (row.cwd == null || row.cwd === '') {
    console.log(`  ? ${String(row.id).padEnd(width)}  取不到工作目录，跳过`)
    skipped += 1
    continue
  }
  if (target === undefined) {
    console.log(`  - ${String(row.id).padEnd(width)}  ${title}  cwd=${row.cwd} → 没有对应工作区，保持未分组`)
    skipped += 1
    continue
  }
  if (!apply) {
    console.log(`  → ${String(row.id).padEnd(width)}  ${title}  → ${target.path}（待补登）`)
    continue
  }
  const result = await api(`/api/sessions/${encodeURIComponent(row.id)}/attach`, { method: 'POST', body: {} })
  const outcome = result.json?.result ?? 'unknown'
  if (result.status === 200 && result.json?.ok === true) {
    console.log(`  ✓ ${String(row.id).padEnd(width)}  ${title}  → ${target.path}`)
    attached += 1
  } else {
    console.log(`  ✗ ${String(row.id).padEnd(width)}  ${title}  → ${target.path}：HTTP ${result.status} ${JSON.stringify(result.json)}`)
    failed += 1
  }
}

if (!apply) {
  console.log(`\n体检模式：${rows.length - skipped} 条可补登（加 --apply 执行），${skipped} 条无需处理`)
} else {
  console.log(`\n补登完成：成功 ${attached} 条，失败 ${failed} 条，跳过 ${skipped} 条`)
  console.log('桌面端侧边栏刷新后即可在这些工作区下看到它们；账本由宿主写入，无需手工改 workspace.json。')
}
