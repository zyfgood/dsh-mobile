/* 离线冒烟测试：提问竞速 / 上传 / 补答 / prompt 附件（假 ctx 驱动 MobileServer.handleApi） */
import assert from 'node:assert/strict'
import { MobileServer } from '../lib/index.js'

let passed = 0
const test = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`) }
  catch (error) { console.error(`  ✗ ${name}\n    ${error?.stack ?? error}`); process.exitCode = 1 }
}

/* ── 假对象 ─────────────────────────────────────────────────────────── */

function makeServer(overrides = {}) {
  const listeners = []
  const services = { userQuestions: undefined, fileUploads: undefined, ...overrides.services }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: (event, fn) => { listeners.push([event, fn]); return () => {} },
    effect: (fn) => fn(),
    get: (name) => services[name],
    sessionController: overrides.sessionController ?? {},
  }
  const config = {
    maxUploadMb: 1,
    allowUpload: true,
    answerQuestions: true,
    allowNewSession: true,
    ...overrides.config,
  }
  const server = new MobileServer(ctx, config, {}, { token: 'x'.repeat(43), cookieSecret: 'y'.repeat(43) })
  server.listSessions = async () => overrides.rows ?? [{ id: 's1', origin: 'main' }]
  return { server, listeners }
}

function jsonReq(body, method = 'POST') {
  const chunks = [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers: {},
    [Symbol.asyncIterator]() {
      let i = 0
      return { next: async () => (i < chunks.length ? { value: chunks[i++], done: false } : { done: true }) }
    },
  }
}

function rawReq(chunks, headers = {}, method = 'POST') {
  const buffers = chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))
  return {
    method,
    headers,
    [Symbol.asyncIterator]() {
      let i = 0
      return { next: async () => (i < buffers.length ? { value: buffers[i++], done: false } : { done: true }) }
    },
  }
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writableEnded: false,
    setHeader(k, v) { this.headers[k] = v },
    write(c) { this.body += c; return true },
    end(c) { if (c !== undefined) this.body += c; this.writableEnded = true },
  }
}

const call = async (server, method, pathname, req, query = '') => {
  const url = new URL(`http://m.local${pathname}${query}`)
  await server.handleApi(req ?? jsonReq({}), fakeResLike(method, url), url, pathname)
  return lastRes
}

/* 简化：直接内联 fakeRes 以便断言 */
let lastRes
const fakeResLike = () => { lastRes = fakeRes(); return lastRes }
const run = async (server, method, pathname, req, query = '') => {
  const url = new URL(`http://m.local${pathname}${query}`, 'http://m.local')
  const r = req ?? jsonReq({})
  r.method = method
  lastRes = fakeRes()
  await server.handleApi(r, lastRes, url, pathname)
  return { status: lastRes.statusCode, json: JSON.parse(lastRes.body || 'null') }
}

const addWatcher = (server, sessionId) => {
  const frames = []
  const res = {
    writableEnded: false,
    write(chunk) { frames.push(String(chunk)); return true },
    once() {},
  }
  const stream = { res, abort: new AbortController(), sessionId }
  server.streams.add(stream)
  return frames
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ── 1. 提问竞速 ────────────────────────────────────────────────────── */

console.log('提问竞速：')

await test('无手机跟随 → 不拦截', async () => {
  const { server } = makeServer()
  const result = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c1', timed: true } },
    () => Promise.resolve('desktop'),
  )
  assert.equal(result, undefined)
})

await test('手机先答 → 拦截 Promise 以手机答案生效，桌面后续答案被忽略', async () => {
  const { server } = makeServer()
  const frames = addWatcher(server, 's1')
  let desktopResolve
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1', question: '选哪个' }], agent: { session: { id: 's1' } }, wait: { callId: 'c1', timed: true }, signal: new AbortController().signal },
    () => new Promise((resolve) => { desktopResolve = resolve }),
  )
  assert.ok(handled instanceof Promise)
  assert.match(frames.join('|'), /event: question/)
  const entry = server.openQuestions.get('s1|c1')
  assert.ok(entry, '等待中的问题应登记在 openQuestions')
  entry.resolve({ answers: [{ id: 'q1', selected: ['甲'] }] })
  const answer = await handled
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['甲'] }] })
  assert.equal(server.openQuestions.size, 0)
  assert.match(frames.join('|'), /event: question-closed/)
  desktopResolve({ answers: 'late' })
  await sleep(10)
  assert.equal(server.openQuestions.size, 0)
})

await test('桌面先答 → 拦截 Promise 采用桌面答案并推送 question-closed(by:other)', async () => {
  const { server } = makeServer()
  const frames = addWatcher(server, 's1')
  const desktopAnswer = { answers: [{ id: 'q1', selected: ['乙'] }] }
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c2', timed: true }, signal: new AbortController().signal },
    async () => { await sleep(5); return desktopAnswer },
  )
  assert.deepEqual(await handled, desktopAnswer)
  assert.match(frames.join('|'), /by.*other/)
})

await test('超时（timed）下游拒绝 → 推 question-expired 并把拒绝传回宿主', async () => {
  const { server } = makeServer()
  const frames = addWatcher(server, 's1')
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c3', timed: true }, signal: new AbortController().signal },
    async () => { throw new Error('timeout') },
  )
  await assert.rejects(handled, /timeout/)
  assert.match(frames.join('|'), /event: question-expired/)
  assert.equal(server.openQuestions.size, 0)
})

await test('无限等待且桌面无人 → 下游拒绝后仍等手机答案', async () => {
  const { server } = makeServer()
  addWatcher(server, 's1')
  const signal = new AbortController().signal
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c4', timed: false }, signal },
    async () => { throw new Error('no provider') },
  )
  await sleep(10)
  const entry = server.openQuestions.get('s1|c4')
  assert.equal(entry.downstream, 'failed')
  entry.resolve({ answers: [{ id: 'q1', custom: '自定义回答' }] })
  assert.deepEqual(await handled, { answers: [{ id: 'q1', custom: '自定义回答' }] })
})

await test('手机离开后无桌面通道的问题被释放（onWatchersGone）', async () => {
  const { server } = makeServer()
  const stream = { res: { writableEnded: true, write: () => false, once() {} }, abort: new AbortController(), sessionId: 's1' }
  server.streams.add(stream)
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c5', timed: false }, signal: new AbortController().signal },
    async () => { throw new Error('no provider') },
  )
  await sleep(10)
  server.streams.delete(stream)
  server.onWatchersGone('s1')
  await assert.rejects(handled, /手机端已断开/)
})

await test('signal abort 传导拒绝（回合取消不挂死）', async () => {
  const { server } = makeServer()
  addWatcher(server, 's1')
  const controller = new AbortController()
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c6', timed: false }, signal: controller.signal },
    () => new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted')))),
  )
  await sleep(5)
  controller.abort()
  await assert.rejects(handled)
})

await test('同一 callId 不重复登记', async () => {
  const { server } = makeServer()
  addWatcher(server, 's1')
  const request = { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c7', timed: true }, signal: new AbortController().signal }
  const first = server.tryInterceptQuestion(request, async () => 'a')
  const second = server.tryInterceptQuestion(request, async () => 'b')
  assert.ok(first instanceof Promise)
  assert.equal(second, undefined)
  await first
})

/* ── 2. questions / answer 路由 ────────────────────────────────────── */

console.log('问答路由：')

await test('GET questions 合并 open + continued 并按 callId 去重', async () => {
  const { server } = makeServer({
    sessionController: {
      projections: async () => ({
        values: { userQuestions: { active: [
          { callId: 'c-open', state: 'continued', questions: [{ id: 'q1' }] },
          { callId: 'c-cont', state: 'continued', questions: [{ id: 'q2' }] },
          { callId: 'x', state: 'open', questions: [] },
        ] } },
      }),
    },
  })
  addWatcher(server, 's1')
  server.tryInterceptQuestion(
    { questions: [{ id: 'q1', question: '甲' }], agent: { session: { id: 's1' } }, wait: { callId: 'c-open', timed: true }, signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  const result = await run(server, 'GET', '/api/sessions/s1/questions')
  assert.equal(result.status, 200)
  const byCall = Object.fromEntries(result.json.questions.map((q) => [q.callId, q.state]))
  assert.deepEqual(byCall, { 'c-open': 'open', 'c-cont': 'continued' })
})

await test('POST answer（open 中的问题）→ mode:open 并让竞速 Promise 生效', async () => {
  const { server } = makeServer()
  addWatcher(server, 's1')
  const handled = server.tryInterceptQuestion(
    { questions: [{ id: 'q1' }], agent: { session: { id: 's1' } }, wait: { callId: 'c8', timed: true }, signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  const result = await run(server, 'POST', '/api/sessions/s1/answer', jsonReq({
    callId: 'c8',
    answers: [{ id: 'q1', selected: ['甲'], custom: '补充' }],
  }))
  assert.equal(result.json.mode, 'open')
  assert.deepEqual(await handled, { answers: [{ id: 'q1', selected: ['甲'], custom: '补充' }] })
})

await test('POST answer（continued）→ resolveAgent 恢复会话后走 userQuestions.answer', async () => {
  const calls = []
  const agent = { id: 'agent-1' }
  const { server } = makeServer({
    services: { userQuestions: { answer: async (a, callId, answer) => { calls.push({ a, callId, answer }); return true } } },
    sessionController: { resolveAgent: async (id) => ({ agent }) },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/answer', jsonReq({
    callId: 'c-old',
    answers: [{ id: 'q1', selected: [] }],
  }))
  assert.equal(result.json.mode, 'continued')
  assert.equal(result.json.closed, false)
  assert.deepEqual(calls, [{ a: agent, callId: 'c-old', answer: { answers: [{ id: 'q1', selected: [] }] } }])
})

await test('POST answer 参数校验：空答案 400', async () => {
  const { server } = makeServer()
  const result = await run(server, 'POST', '/api/sessions/s1/answer', jsonReq({ callId: 'c9', answers: [] }))
  assert.equal(result.status, 400)
  assert.equal(result.json.code, 'bad-answer')
})

await test('POST answer 会话不可恢复 → 409', async () => {
  const { server } = makeServer({
    services: { userQuestions: { answer: async () => true } },
    sessionController: { resolveAgent: async () => ({ error: { code: 'session/gone', message: '会话已删除' } }) },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/answer', jsonReq({ callId: 'cx', answers: [{ id: 'q', selected: ['a'] }] }))
  assert.equal(result.status, 409)
})

/* ── 3. 上传 ───────────────────────────────────────────────────────── */

console.log('上传：')

await test('图片上传走 uploadImageStream，收据与字节数正确', async () => {
  const seen = []
  const { server } = makeServer({
    services: { fileUploads: {
      uploadImageStream: async ({ sessionId, data, mediaType }) => {
        let size = 0
        for await (const chunk of data) size += chunk.length
        seen.push({ sessionId, mediaType, size })
        return { receiptId: 'r-img', file: {} }
      },
      uploadStream: async () => { throw new Error('不应走普通通道') },
    } },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/upload', rawReq(['AAA', 'BBBB']), '?name=a.png&mime=image/png')
  assert.equal(result.status, 200)
  assert.equal(result.json.receiptId, 'r-img')
  assert.equal(result.json.size, 7)
  assert.deepEqual(seen, [{ sessionId: 's1', mediaType: 'image/png', size: 7 }])
})

await test('类型被拒且未消费请求体 → 回退 uploadStream', async () => {
  const order = []
  const { server } = makeServer({
    services: { fileUploads: {
      uploadImageStream: async () => { order.push('image'); throw new Error('type not accepted') },
      uploadStream: async ({ data }) => {
        order.push('file')
        let size = 0
        for await (const chunk of data) size += chunk.length
        assert.equal(size, 3)
        return { receiptId: 'r-file' }
      },
    } },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/upload', rawReq(['ABC']), '?name=x.bin&mime=image/png')
  assert.equal(result.json.receiptId, 'r-file')
  assert.deepEqual(order, ['image', 'file'])
})

await test('消费后失败不回退，直接报错', async () => {
  let uploadStreamCalls = 0
  const { server } = makeServer({
    services: { fileUploads: {
      uploadImageStream: async ({ data }) => { for await (const _ of data) { /* 消费 */ } throw new Error('too large') },
      uploadStream: async () => { uploadStreamCalls += 1; return { receiptId: 'no' } },
    } },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/upload', rawReq(['ABC']), '?mime=image/png')
  assert.equal(result.status, 400)
  assert.match(result.json.error, /too large/)
  assert.equal(uploadStreamCalls, 0)
})

await test('content-length 超限 → 413；流式超限 → 413', async () => {
  const { server } = makeServer({
    config: { maxUploadMb: 1 },
    services: { fileUploads: { uploadStream: async () => ({ receiptId: 'r' }) } },
  })
  const big = await run(server, 'POST', '/api/sessions/s1/upload', rawReq(['x'], { 'content-length': String(2 * 1024 * 1024) }), '?name=big')
  assert.equal(big.status, 413)
  let consumed = 0
  const { server: server2 } = makeServer({
    config: { maxUploadMb: 1 },
    services: { fileUploads: { uploadStream: async ({ data }) => { for await (const c of data) consumed += c.length; return { receiptId: 'r' } } } },
  })
  const overflow = await run(server2, 'POST', '/api/sessions/s1/upload', rawReq([Buffer.alloc(600 * 1024), Buffer.alloc(600 * 1024)]), '?name=ovf')
  assert.equal(overflow.status, 413)
  // 超限时生成器在越界 chunk 前抛出：桩至少消费了第一 chunk，但绝不会完整收到两 chunk。
  assert.ok(consumed >= 600 * 1024 && consumed < 1024 * 1024)
})

await test('上传关闭 / 子代理会话拒绝', async () => {
  const { server } = makeServer({ config: { allowUpload: false }, services: { fileUploads: {} } })
  const off = await run(server, 'POST', '/api/sessions/s1/upload', rawReq(['x']))
  assert.equal(off.status, 403)
  const { server: s2 } = makeServer({
    rows: [{ id: 's9', origin: 'subagent' }],
    services: { fileUploads: { uploadStream: async () => ({ receiptId: 'r' }) } },
  })
  const sub = await run(s2, 'POST', '/api/sessions/s9/upload', rawReq(['x']))
  assert.equal(sub.json.code, 'subagent-not-writable')
})

await test('文件名净化（去路径分隔与控制字符）', async () => {
  let captured
  const { server } = makeServer({
    services: { fileUploads: { uploadStream: async ({ name }) => { captured = name; return { receiptId: 'r' } } } },
  })
  await run(server, 'POST', '/api/sessions/s1/upload', rawReq(['x']), `?name=${encodeURIComponent('..\\..\\evil\u0001name.txt')}`)
  assert.ok(!captured.includes('\\') && !captured.includes('\u0001') && !/[\\/:*?"<>|]/.test(captured))
})

/* ── 4. prompt 附件 ────────────────────────────────────────────────── */

console.log('prompt 附件：')

await test('附件在前、文本在后进入 content', async () => {
  let promptParams
  const { server } = makeServer({
    sessionController: { prompt: async (params) => { promptParams = params; return { requestId: params.requestId } } },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/prompt', jsonReq({ text: '看看这张图', attachments: ['rcpt-aaa', 'rcpt-bbb'] }))
  assert.equal(result.status, 200)
  assert.deepEqual(promptParams.content, [
    { type: 'file', receiptId: 'rcpt-aaa' },
    { type: 'file', receiptId: 'rcpt-bbb' },
    { type: 'text', text: '看看这张图' },
  ])
})

await test('只有附件也允许发送', async () => {
  let promptParams
  const { server } = makeServer({
    sessionController: { prompt: async (params) => { promptParams = params; return { requestId: params.requestId } } },
  })
  const result = await run(server, 'POST', '/api/sessions/s1/prompt', jsonReq({ text: '', attachments: ['rcpt-only'] }))
  assert.equal(result.status, 200)
  assert.deepEqual(promptParams.content, [{ type: 'file', receiptId: 'rcpt-only' }])
})

await test('伪造/畸形收据 → 400，空文本+空附件 → 400', async () => {
  const { server } = makeServer({ sessionController: { prompt: async () => ({}) } })
  const bad = await run(server, 'POST', '/api/sessions/s1/prompt', jsonReq({ text: 'hi', attachments: ['no space ok'] }))
  assert.equal(bad.status, 400)
  const empty = await run(server, 'POST', '/api/sessions/s1/prompt', jsonReq({ text: '', attachments: [] }))
  assert.equal(empty.status, 400)
})

/* ── 5. 事件监听注册 ──────────────────────────────────────────────── */

console.log('监听注册：')

await test('startQuestionListener 注册 user-questions/request 且可卸载', async () => {
  const { server, listeners } = makeServer()
  const off = server.startQuestionListener()
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0][0], 'user-questions/request')
  off()
})

await test('监听器在无手机时透传 next()', async () => {
  const { server, listeners } = makeServer()
  server.startQuestionListener()
  const [, fn] = listeners[0]
  const result = await fn({ questions: [{ id: 'q' }], agent: { session: { id: 'sX' } }, wait: { callId: 'c' } }, async () => 'from-next')
  assert.equal(result, 'from-next')
})

await test('attachAgentListener：agent.ctx.on 注册、幂等、release 卸载', async () => {
  const agentRegs = []
  const agent = { ctx: { on: (event, fn) => { agentRegs.push([event, fn]); return () => { agentRegs.length = 0 } } } }
  const { server } = makeServer({ sessionController: { resolveAgent: async (id) => ({ agent }) } })
  addWatcher(server, 's1')
  await server.attachAgentListener('s1')
  assert.equal(agentRegs.length, 1)
  assert.equal(agentRegs[0][0], 'user-questions/request')
  await server.attachAgentListener('s1')
  assert.equal(agentRegs.length, 1)
  server.releaseAgentListener('s1')
  assert.equal(agentRegs.length, 0)
})

await test('attachAgentListener：无 agent / resolveAgent 缺失时优雅跳过', async () => {
  const { server } = makeServer({ sessionController: { resolveAgent: async () => ({ error: { code: 'gone' } }) } })
  addWatcher(server, 's1')
  await server.attachAgentListener('s1')
  assert.equal(server.agentListeners.size, 0)
  const { server: s2 } = makeServer()
  await s2.attachAgentListener('s1')
  assert.equal(s2.agentListeners.size, 0)
})

await test('agent 域监听进入后：手机在跟即推 question 帧，POST /answer(open) 即席生效', async () => {
  const agentRegs = []
  const agent = { session: { id: 's2' }, ctx: { on: (event, fn) => { agentRegs.push([event, fn]); return () => {} } } }
  const { server } = makeServer({ sessionController: { resolveAgent: async () => ({ agent }) } })
  const frames = addWatcher(server, 's2')
  await server.attachAgentListener('s2')
  const [, fn] = agentRegs[0]
  const handled = fn(
    { questions: [{ id: 'q1', question: '选哪个' }], agent, wait: { callId: 'ca', timed: true }, signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  assert.ok(handled instanceof Promise)
  await sleep(10)
  assert.match(frames.join('|'), /event: question/)
  const resp = await run(server, 'POST', '/api/sessions/s2/answer', jsonReq({ callId: 'ca', answers: [{ id: 'q1', selected: ['甲'] }] }))
  assert.equal(resp.json.mode, 'open')
  assert.deepEqual(await handled, { answers: [{ id: 'q1', selected: ['甲'] }] })
})

/* ── 6. shadow 提问工具（手机新建会话） ─────────────────────────────── */

console.log('shadow 提问工具：')

await test('setup 注册手机版 ask_user_question；execute 推 question 帧并由作答 resolve', async () => {
  const { server } = makeServer()
  const registered = []
  const agentCtx = { get: (name) => (name === 'tools' ? { register: (t) => registered.push(t) } : undefined) }
  await server.buildMobileAgentSetup()(agentCtx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'ask_user_question')
  const frames = addWatcher(server, 's9')
  const exec = { agent: { id: 's9' }, signal: new AbortController().signal }
  const promise = registered[0].execute({ questions: [{ id: 'q1', question: '吃啥' }] }, exec)
  await sleep(10)
  assert.match(frames.join('|'), /event: question/)
  const key = [...server.openQuestions.keys()].find((k) => k.startsWith('s9|mob-'))
  assert.ok(key, 'shadow 提问应登记 openQuestions')
  const resp = await run(server, 'POST', '/api/sessions/s9/answer', jsonReq({ callId: key.split('|')[1], answers: [{ id: 'q1', selected: ['面'] }] }))
  assert.equal(resp.json.mode, 'open')
  assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['面'] }] })
  assert.match(frames.join('|'), /question-closed/)
  assert.equal(server.openQuestions.size, 0)
})

await test('shadow 提问：回合取消(signal abort) → ASK_ABORTED；无问题 → EMPTY_QUESTIONS', async () => {
  const { server } = makeServer()
  const registered = []
  await server.buildMobileAgentSetup()({ get: (name) => (name === 'tools' ? { register: (t) => registered.push(t) } : undefined) })
  addWatcher(server, 's9')
  const ac = new AbortController()
  const promise = registered[0].execute({ questions: [{ id: 'q' }] }, { agent: { id: 's9' }, signal: ac.signal })
  await sleep(5)
  ac.abort()
  await assert.rejects(promise, /aborted/)
  assert.equal(server.openQuestions.size, 0)
  await assert.rejects(registered[0].execute({ questions: [] }, { agent: { id: 's9' } }), /at least one question/)
  const noSession = registered[0].execute({ questions: [{ id: 'q' }] }, {})
  await assert.rejects(noSession, /无法定位/)
})

await test('create 路由带 setup 建会话；带 setup 失败时降级重试', async () => {
  const calls = []
  const { server } = makeServer({
    sessionController: {
      create: async (params) => {
        calls.push(params)
        if (params.setup !== undefined) throw new Error('setup unsupported')
        return { sessionId: 's-new' }
      },
    },
  })
  const cwd = process.cwd()
  const result = await run(server, 'POST', '/api/sessions', jsonReq({ cwd }))
  assert.equal(result.status, 200)
  assert.equal(result.json.questionMode, 'continued')
  assert.equal(calls.length, 2)
  assert.equal(typeof calls[0].setup, 'function')
  assert.equal(calls[1].setup, undefined)
})

/* ── 7. 新建会话归入工作区（桌面端分组的唯一真源是 sessionIds 账本） ────── */

console.log('归入工作区：')

const createWithRegistry = async (services, cwd = process.cwd()) => {
  const { server } = makeServer({
    services,
    sessionController: { create: async () => ({ sessionId: 's-new' }) },
  })
  const result = await run(server, 'POST', '/api/sessions', jsonReq({ cwd }))
  return { server, result }
}

await test('目录已有工作区 → 建完即 attachSession，不再落「未分组」', async () => {
  const attached = []
  const { result } = await createWithRegistry({
    workspaceRegistry: {
      resolveByPath: async (path) => ({ path, attachSession: async (id) => { attached.push(id) } }),
    },
  })
  assert.equal(result.status, 200)
  assert.deepEqual(attached, ['s-new'])
})

await test('目录尚无对应工作区 → 不擅自建组，会话保持未分组且创建成功', async () => {
  const attached = []
  const { result } = await createWithRegistry({
    workspaceRegistry: {
      resolveByPath: async () => undefined,
      create: async () => { throw new Error('不应被调用') },
      attachSession: async (id) => { attached.push(id) },
    },
  })
  assert.equal(result.status, 200)
  assert.equal(result.json.sessionId, 's-new')
  assert.deepEqual(attached, [])
})

await test('attach 失败（cwd 校验不过等）只记日志，不阻断新建会话', async () => {
  const { result } = await createWithRegistry({
    workspaceRegistry: {
      resolveByPath: async () => ({ attachSession: async () => { throw new Error("its cwd resolves to 'D:\\\\other'") } }),
    },
  })
  assert.equal(result.status, 200)
  assert.equal(result.json.sessionId, 's-new')
})

await test('宿主没有 workspaceRegistry 服务时优雅跳过（旧宿主）', async () => {
  const { result } = await createWithRegistry({})
  assert.equal(result.status, 200)
  const { server } = makeServer()
  server.ctx.get = () => { throw new Error('service lookup unsupported') }
  await server.attachToWorkspace('s-x', process.cwd())
})

await test('POST /api/sessions/:id/attach 补登历史会话（cwd 缺省取会话行）', async () => {
  const attached = []
  const { server } = makeServer({
    rows: [{ id: 's-old', origin: 'main', cwd: 'D:\\DSHProjects' }],
    services: {
      workspaceRegistry: {
        resolveByPath: async (path) => ({ path, attachSession: async (id) => { attached.push([id, path]) } }),
      },
    },
  })
  const result = await run(server, 'POST', '/api/sessions/s-old/attach', jsonReq({}))
  assert.equal(result.status, 200)
  assert.deepEqual(result.json, { ok: true, sessionId: 's-old', cwd: 'D:\\DSHProjects', result: 'attached' })
  assert.deepEqual(attached, [['s-old', 'D:\\DSHProjects']])
})

await test('attach 路由：目录无工作区返回 ok:false / no-workspace；宿主不支持返回 400', async () => {
  const { server } = makeServer({
    rows: [{ id: 's-old', origin: 'main', cwd: 'D:\\newdir' }],
    services: { workspaceRegistry: { resolveByPath: async () => undefined } },
  })
  const missing = await run(server, 'POST', '/api/sessions/s-old/attach', jsonReq({}))
  assert.deepEqual(missing.json, { ok: false, sessionId: 's-old', cwd: 'D:\\newdir', result: 'no-workspace' })
  const bare = makeServer({ rows: [{ id: 's-old', origin: 'main', cwd: 'D:\\newdir' }] })
  const unsupported = await run(bare.server, 'POST', '/api/sessions/s-old/attach', jsonReq({}))
  assert.equal(unsupported.status, 400)
  assert.equal(unsupported.json.code, 'workspace-unavailable')
})

await test('GET /api/workspaces 列出账本（判断目录是否已是工作区的唯一依据）', async () => {
  const { server } = makeServer({
    services: {
      workspaceRegistry: {
        list: () => ([
          { id: 'ws-1', path: 'D:\\DSHProjects', title: 'DSHProjects', sessionIds: ['a', 'b'] },
          { id: 'ws-2', path: 'D:\\other', title: 'other', sessionIds: undefined },
        ]),
      },
    },
  })
  const result = await run(server, 'GET', '/api/workspaces')
  assert.equal(result.status, 200)
  assert.deepEqual(result.json.items, [
    { id: 'ws-1', path: 'D:\\DSHProjects', title: 'DSHProjects', sessionCount: 2 },
    { id: 'ws-2', path: 'D:\\other', title: 'other', sessionCount: 0 },
  ])
})

await test('GET /api/workspaces：旧宿主无 registry 服务时返回 400', async () => {
  const { server } = makeServer()
  const result = await run(server, 'GET', '/api/workspaces')
  assert.equal(result.status, 400)
  assert.equal(result.json.code, 'workspace-unavailable')
})

console.log(`\n${passed} 项通过${process.exitCode ? '（存在失败）' : '，全部通过'}`)
