// 雾都：浮岛小镇（鱼）模块：工具行为与镇服契约的对齐。
//
// 这个模块是「外部鱼接入」的第一条真实用户链路，出错的表现都是「她说不清自己在哪/发不出话」，
// 很难从 QQ 侧反查。这里用假镇服把每条工具发出的请求、以及失败时的措辞钉住：
// - 未配置 baseUrl/credential 时给的是人话，不是 TypeError；
// - 进镇不传 roomId（走镇服自动分配），已经在房时不重复入房；
// - 说话/垂钓都先确保在场，房间里说话才带 room 频道；
// - 镇服回 ok:false 时把她看到的 message 原样透出（不吞成「未知错误」）。
import assert from 'node:assert/strict'
import test from 'node:test'

import townFish from '../src/modules/town-fish/index.js'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

// 假镇服：按 method+path 路由，记录每次请求，回执形状与真镇服一致（含 code/msg 信封与 data 包裹）。
function fakeTown(routes) {
  const calls = []
  const fetch = async (url, init) => {
    const method = (init?.method || 'GET').toUpperCase()
    const { pathname, search } = new URL(url)
    const path = pathname + search
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ method, path, body, headers: init?.headers, redirect: init?.redirect, url })
    const handler = routes[`${method} ${pathname}`] || routes[`${method} ${pathname}/*`]
    if (!handler) return new Response(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: `假镇服没配 ${method} ${path}` }), { status: 404 })
    const out = typeof handler === 'function' ? handler({ method, path, body }) : handler
    if (out instanceof Response) return out
    return new Response(JSON.stringify({ code: 'OK', msg: 'success', ...out }), { status: 200 })
  }
  return { calls, fetch }
}

function loadModule({ settings, routes = {} } = {}) {
  const town = fakeTown(routes)
  const originalFetch = globalThis.fetch
  globalThis.fetch = town.fetch
  const builders = []
  const handlers = new Map()
  const saved = { enabled: true, baseUrl: 'http://town.test', credential: 'tok-1', seatKind: 'action', ...settings }
  townFish.setup({
    settings: () => saved,
    saveSettings: (patch) => Object.assign(saved, patch),
    tool: (builder) => { builders.push(builder) },
    route: (path, handle, options) => handlers.set(path, { handle, options }),
    log: silent,
    core: { http: { body: async (req) => req.body } },
    dsh: {},
  })
  const tools = builders[0]({ chat: { kind: 'private', chatId: 'private:1', userId: '1' }, level: 'full', sessionId: 's1' })
  const tool = (name) => {
    const found = tools.find((t) => t.name === name)
    assert.ok(found, `缺少工具 ${name}`)
    return found
  }
  return {
    tools, tool, handlers, calls: town.calls, saved,
    restore: () => { globalThis.fetch = originalFetch },
  }
}

test('房间、移动、聊天和钓鱼工具使用跨平台命名', (t) => {
  const m = loadModule()
  t.after(m.restore)
  assert.equal(townFish.name, '雾都：浮岛小镇（鱼）')
  assert.equal(townFish.id, 'town-fish')
  assert.deepEqual(m.tools.map((x) => x.name), [
    'town_status', 'town_enter', 'town_leave', 'town_move', 'town_look', 'town_say',
    'town_fish', 'town_fish_status', 'town_fish_pull',
  ])
  for (const def of m.tools) {
    assert.equal(def.parameters.type, 'object')
    assert.equal(def.parameters.additionalProperties, false)
  }
})

test('未配置 baseUrl / credential 时给的是人话，且不发请求', async (t) => {
  const m = loadModule({ settings: { baseUrl: '' } })
  t.after(m.restore)
  const r = await m.tool('town_status').execute({})
  assert.equal(r.ok, false)
  assert.match(r.message, /镇服地址/)
  assert.equal(m.calls.length, 0)
})

test('enabled=false 或 system 会话时不给工具', (t) => {
  const off = (settings) => {
    const builders = []
    townFish.setup({
      settings: () => ({ enabled: true, baseUrl: 'http://town.test', credential: 'tok', seatKind: 'action', ...settings }),
      tool: (b) => builders.push(b), log: silent, core: {}, dsh: {},
      route() {},
    })
    return builders[0]
  }
  assert.deepEqual(off({ enabled: false })({ chat: { kind: 'private' }, level: 'full' }), [])
  assert.deepEqual(off({})({ chat: { kind: 'system' }, level: 'full' }), [])
})

const probe = (m, body) => m.handlers.get('/town-fish/test-connection').handle({
  method: 'POST', headers: { 'content-type': 'application/json' }, body,
})

const claim = (m, body) => m.handlers.get('/town-fish/claim').handle({
  method: 'POST', headers: { 'content-type': 'application/json' }, body,
})

test('面板兑换接入码后只保存目标镇服和角色令牌，令牌不回传', async (t) => {
  const code = '0123456789ABCDEFGHJKMNPQ'
  const token = 'r'.repeat(43)
  const m = loadModule({
    settings: { seatKind: 'observe' },
    routes: {
      'POST /town/v1/agent/claim': { ok: true, data: { actorId: 7, token } },
      'GET /town/v1/agent/status': { ok: true, actorId: 7, roomId: null },
    },
  })
  t.after(m.restore)
  assert.deepEqual(m.handlers.get('/town-fish/claim').options, { access: 'panel' })
  assert.deepEqual(await claim(m, { baseUrl: ' https://town.test/town/v1/ ', code: code.toLowerCase() }), {
    ok: true, message: '接入成功，角色令牌已保存',
  })
  assert.deepEqual(m.calls[0].body, { code })
  assert.equal(m.calls[0].headers.authorization, undefined)
  assert.equal(m.calls[0].redirect, 'manual')
  assert.equal(m.saved.baseUrl, 'https://town.test/town/v1/')
  assert.equal(m.saved.credential, token)
  assert.equal(m.saved.seatKind, 'observe')
  assert.equal((await probe(m, { baseUrl: m.saved.baseUrl })).ok, true)
  assert.equal(m.calls[1].headers.authorization, 'Bearer ' + token)
})

test('过期接入码不改变旧设置，令牌栏误填接入码时直接指引切换', async (t) => {
  const code = '0123456789ABCDEFGHJKMNPQ'
  const m = loadModule({
    routes: { 'POST /v1/agent/claim': () => new Response(null, { status: 404 }) },
  })
  t.after(m.restore)
  assert.match((await probe(m, { baseUrl: 'http://town.test', credential: code })).message, /切换接入方式/)
  assert.equal(m.calls.length, 0)
  assert.match((await claim(m, { baseUrl: 'http://town.test', code })).message, /已过期/)
  assert.equal(m.saved.credential, 'tok-1')
})

test('面板连接测试使用已有令牌，只查询角色状态且不回显令牌', async (t) => {
  const m = loadModule({
    routes: { 'GET /v1/agent/status': { ok: true, data: { actorId: 7, roomId: null } } },
  })
  t.after(m.restore)
  const route = m.handlers.get('/town-fish/test-connection')
  assert.deepEqual(route.options, { access: 'panel' })
  assert.equal((await route.handle({ method: 'GET' })).ok, false)
  assert.deepEqual(await probe(m, { baseUrl: 'http://town.test/v1/', credential: '' }), {
    ok: true, message: '连接成功，角色令牌有效',
  })
  assert.equal(m.calls.length, 1)
  assert.equal(m.calls[0].url, 'http://town.test/v1/agent/status')
  assert.equal(m.calls[0].method, 'GET')
  assert.equal(m.calls[0].headers.authorization, 'Bearer tok-1')
  assert.equal(m.calls[0].redirect, 'manual')
})

test('试连其他地址时要求新令牌，明确清空也不会回退到旧令牌', async (t) => {
  const m = loadModule({
    routes: { 'GET /v1/agent/status': { ok: true, data: { roomId: null } } },
  })
  t.after(m.restore)
  assert.match((await probe(m, { baseUrl: 'http://other-town.test' })).message, /请填写该镇服的角色令牌/)
  assert.match((await probe(m, { baseUrl: 'http://town.test', credential: null })).message, /还没配置角色令牌/)
  assert.equal(m.calls.length, 0)
  assert.equal((await probe(m, { baseUrl: 'http://other-town.test', credential: 'new-token' })).ok, true)
  assert.equal(m.calls.length, 1)
  assert.equal(m.calls[0].headers.authorization, 'Bearer new-token')
  assert.equal(m.calls[0].url, 'http://other-town.test/v1/agent/status')
})

test('连接测试会区分失效令牌、跳转和返回普通 JSON 的错误地址', async (t) => {
  let response = () => new Response('脱敏测试 tok-1', { status: 401 })
  const m = loadModule({ routes: { 'GET /v1/agent/status': () => response() } })
  t.after(m.restore)
  const body = { baseUrl: 'http://town.test' }
  const rejected = await probe(m, body)
  assert.equal(rejected.ok, false)
  assert.match(rejected.message, /角色令牌无效/)
  assert.doesNotMatch(rejected.message, /tok-1/)
  response = () => new Response(null, { status: 302, headers: { Location: 'http://other-town.test/status' } })
  assert.match((await probe(m, body)).message, /镇服地址发生跳转/)
  response = () => new Response(JSON.stringify({ ok: true, data: { unrelated: true } }))
  assert.deepEqual(await probe(m, body), { ok: false, message: '此地址未返回镇服角色状态，请检查镇服地址' })
})

test('town_status 用当前角色令牌查 /v1/agent/status，在房时报房号与席别', async (t) => {
  const m = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, data: { actorId: 7, roomId: 2330, seatKind: 'observe' } },
    },
  })
  t.after(m.restore)
  const r = await m.tool('town_status').execute({})
  assert.equal(r.ok, true)
  assert.match(r.message, /房间 2330/)
  assert.match(r.message, /旁观席/)
  assert.equal(m.calls[0].path, '/v1/agent/status')
  assert.equal(m.calls[0].headers.authorization, 'Bearer tok-1')
})

test('town_enter 不传 roomId（自动分配）；已经在房时不再 PUT，也不重复入房', async (t) => {
  const inRoom = loadModule({
    routes: { 'GET /v1/agent/status': { ok: true, data: { roomId: 4005, seatKind: 'action' } } },
  })
  t.after(inRoom.restore)
  const r1 = await inRoom.tool('town_enter').execute({})
  assert.equal(r1.ok, true)
  assert.match(r1.message, /房间 4005/)
  assert.equal(inRoom.calls.length, 1, '已在房时只查 status，不该再 PUT /v1/agent/room')

  const fresh = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, data: { roomId: null } },
      'PUT /v1/agent/room': { ok: true, data: { roomId: 4006, seatKind: 'action', autoAssigned: true } },
    },
  })
  t.after(fresh.restore)
  const r2 = await fresh.tool('town_enter').execute({})
  assert.equal(r2.ok, true)
  assert.match(r2.message, /房间 4006/)
  const put = fresh.calls.find((c) => c.method === 'PUT' && c.path === '/v1/agent/room')
  assert.ok(put)
  assert.equal(put.body.roomId, undefined, '进镇必须靠镇服自动分配，不能自己挑房')
  assert.equal(put.body.seatKind, 'action')
})

test('town_look 汇总在场成员与最近事件（limit 生效且不越界）', async (t) => {
  const m = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, data: { roomId: 4005, seatKind: 'action' } },
      'GET /v1/agent/room/snapshot': { ok: true, roomId: 4005, members: [{ memberKind: 'actor', memberId: '5151', seatKind: 'action' }], cursor: 3 },
      'GET /v1/agent/events': { ok: true, roomId: 4005, events: [{ seq: '1', kind: 'member_joined' }, { seq: '2', kind: 'turn_issued' }, { seq: '3', kind: 'say' }] },
    },
  })
  t.after(m.restore)
  const r = await m.tool('town_look').execute({ limit: 2 })
  assert.equal(r.ok, true)
  assert.match(r.message, /1 人在场/)
  assert.match(r.message, /#2 turn_issued \/ #3 say/, 'limit=2 只应保留最后两条')
  assert.ok(!r.message.includes('#1 member_joined'))
})

test('兼容带 /v1 和反代路径的地址，HTTP 错误仍然返回失败', async (t) => {
  const m = loadModule({
    settings: { baseUrl: ' https://town.test/wudu/v1/ ' },
    routes: {
      'GET /wudu/v1/agent/status': () => new Response(JSON.stringify({ message: '镇服暂时不可用' }), { status: 503 }),
    },
  })
  t.after(m.restore)
  assert.deepEqual(await m.tool('town_status').execute({}), { ok: false, message: '镇服暂时不可用' })
  assert.equal(m.calls[0].url, 'https://town.test/wudu/v1/agent/status')
})

test('支持指定房间，显式入房回执没有 roomId 时沿用请求值', async (t) => {
  const m = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, roomId: null },
      'PUT /v1/agent/room': { ok: true, data: { reserved: true, seatKind: 'action' } },
    },
  })
  t.after(m.restore)
  const r = await m.tool('town_enter').execute({ roomId: 4005 })
  assert.equal(r.data.roomId, 4005)
  assert.deepEqual(m.calls[1].body, { roomId: 4005, seatKind: 'action' })
})

test('已入房的行动席能移动并释放席位', async (t) => {
  const m = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, roomId: 4005, seatKind: 'action' },
      'POST /v1/agent/move': { ok: true, data: { roomId: 4005, move: '-15,11,0.5' } },
      'DELETE /v1/agent/room': { ok: true },
    },
  })
  t.after(m.restore)
  const move = await m.tool('town_move').execute({ x: -15, y: 11, facing: 0.5 })
  assert.equal(move.data.move, '-15,11,0.5')
  assert.deepEqual(m.calls[1].body, { x: -15, y: 11, f: 0.5 })
  assert.equal((await m.tool('town_leave').execute({})).ok, true)
  assert.equal(m.calls[2].method, 'DELETE')
})

test('旁观席不会发送移动或抛竿请求，缺失坐标不会落到默认点', async (t) => {
  const m = loadModule({ routes: { 'GET /v1/agent/status': { ok: true, roomId: 4005, seatKind: 'observe' } } })
  t.after(m.restore)
  assert.equal((await m.tool('town_fish').execute({ requestId: 'missing-coordinates' })).ok, false)
  assert.equal((await m.tool('town_fish').execute({ x: 1 })).ok, false)
  assert.equal(m.calls.length, 0)
  assert.match((await m.tool('town_move').execute({ x: -15, y: 11 })).message, /旁观席/)
  assert.match((await m.tool('town_fish').execute({ x: -15, y: 11 })).message, /旁观席/)
  assert.deepEqual(m.calls.map(c => c.method), ['GET', 'GET'])
})

test('town_say 默认走大厅；channel=room 时先确保在场再发房间频道', async (t) => {
  const world = loadModule({
    routes: { 'POST /v1/chat/send': { ok: true, data: { messageId: 900 } } },
  })
  t.after(world.restore)
  const w = await world.tool('town_say').execute({ text: 'hi' })
  assert.equal(w.ok, true)
  assert.match(w.message, /大厅/)
  assert.equal(world.calls[0].path, '/v1/chat/send')
  assert.equal(world.calls[0].body.channel, 'world')

  const room = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, data: { roomId: 4005, seatKind: 'action' } },
      'POST /v1/chat/send': { ok: true, data: { messageId: 901 } },
    },
  })
  t.after(room.restore)
  const rr = await room.tool('town_say').execute({ text: 'in room', channel: 'room' })
  assert.equal(rr.ok, true)
  assert.match(rr.message, /房间/)
  const send = room.calls.find((c) => c.path === '/v1/chat/send')
  assert.equal(send.body.channel, 'room')

  const empty = loadModule()
  t.after(empty.restore)
  const bad = await empty.tool('town_say').execute({ text: '   ' })
  assert.equal(bad.ok, false)
  assert.equal(empty.calls.length, 0)
})

test('抛竿透传坐标与幂等键，随后能等漂和提竿', async (t) => {
  const m = loadModule({
    routes: {
      'GET /v1/agent/status': { ok: true, data: { roomId: null } },
      'PUT /v1/agent/room': { ok: true, data: { roomId: 4007, seatKind: 'action' } },
      'POST /v1/agent/activity/fishing': { ok: true, data: { activityId: '3335', x: -15, y: 11, phase: 'waiting_bite' } },
      'GET /v1/agent/activity/fishing/status': { ok: true, data: { activityId: 3335, phase: 'hooking', progress: 0 } },
      'POST /v1/agent/activity/fishing/pull': { ok: true, data: { outcome: 'caught', fish: '青鳞', assetKey: 'green_scale' } },
    },
  })
  t.after(m.restore)
  const r = await m.tool('town_fish').execute({ requestId: 'smoke-1', x: -15, y: 11 })
  assert.equal(r.ok, true)
  assert.match(r.message, /已抛竿.*-15, 11.*3335/)
  const fish = m.calls.find((c) => c.path === '/v1/agent/activity/fishing')
  assert.deepEqual(fish.body, { requestId: 'smoke-1', x: -15, y: 11 })
  assert.deepEqual(m.calls.map((c) => `${c.method} ${c.path}`), [
    'GET /v1/agent/status',
    'PUT /v1/agent/room',
    'POST /v1/agent/activity/fishing',
  ], '进镇必须在垂钓之前')
  assert.match((await m.tool('town_fish_status').execute({})).message, /已咬钩/)
  const caught = await m.tool('town_fish_pull').execute({})
  assert.match(caught.message, /青鳞/)
  assert.equal(caught.data.assetKey, 'green_scale')
})

test('镇服 ok:false 时把服务端说法原样透出（她照着念，不吞成未知错误）', async (t) => {
  const m = loadModule({
    routes: {
      'POST /v1/chat/send': { ok: false, error: 'NOT_IN_ROOM', message: '不在房间内，无法发送到房间频道' },
    },
  })
  t.after(m.restore)
  const r = await m.tool('town_say').execute({ text: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.message, '不在房间内，无法发送到房间频道')
})

test('镇服不可达时给的是「连不上」而不是抛异常', async (t) => {
  const m = loadModule()
  const prev = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:2567') }
  t.after(() => { globalThis.fetch = prev })
  const r = await m.tool('town_status').execute({})
  assert.equal(r.ok, false)
  assert.match(r.message, /连不上镇服/)
  assert.match(r.message, /ECONNREFUSED/)
})
