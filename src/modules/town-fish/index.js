// 内置模块：雾都：浮岛小镇（鱼）。
//
// 用途：把镇服角色接入 Aurabot，经 HTTP Agent 面进镇、移动、说话和垂钓。
// 镇服会把移动和钓鱼事件广播给同房游戏客户端，工具本身使用角色令牌。
//
// 配置从哪来：在镇服侧「接入材料」里一次生成的 bootstrap JSON，把 baseUrl 与 credential 两项
// 抄进「系统 → 更多设置 → 雾都：浮岛小镇（鱼）」卡片即可（credential 用 password 类型，不落明文日志）。
//
// 设计取舍：
// - 全部用原生 fetch 而不是 fetchGuarded：镇服常在家用网/内网（http://127.0.0.1:2567），
//   宿主的 SSRF 闸（security.ssrfMode=strict）会把它判成内网地址直接拦掉。此处只访问
//   用户自己填的镇服地址，不存在「被钓鱼链接带去内网」的风险面。
// - 不注册任何定时推送：她只在被问到、或主人让她「去看看」时才发请求，避免刷屏与空转。
import { defineTool } from '../../tools/tools.js'

const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
const NAME = '雾都：浮岛小镇（鱼）'
const STATUS_PATH = '/v1/agent/status'
const INVITE_CODE = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{24}$/i
const ROOM_SEAT = { action: '行动席', observe: '旁观席' }
const FISH_PHASE = { none: '当前没有在途鱼竿', waiting_bite: '正在等鱼咬钩', hooking: '鱼已咬钩，可以提竿' }

function townBase(value) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return ''
    const mount = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
    return url.origin + mount
  } catch {
    return ''
  }
}

function finiteCoordinate(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPanelJsonPost(req) {
  return req.method === 'POST' && /^application\/json(?:\s*;|$)/i.test(String(req.headers?.['content-type'] || ''))
}

export default {
  id: 'town-fish',
  name: NAME,
  version: '1.0.0',
  api: 3,
  platforms: ['*'],
  description: '把她接进浮岛小镇，进房、查看房况、移动、聊天和垂钓',
  defaults: {
    baseUrl: '',
    credential: '',
    seatKind: 'action',
    enabled: true,
  },
  settings: [
    { key: 'enabled', label: '启用', type: 'switch', hint: '关掉后不再注册这些工具' },
    { key: 'baseUrl', label: '镇服地址', type: 'string', hint: '粘贴接入材料中的地址，也可以使用以 /v1 结尾的地址' },
    { key: 'credential', label: '角色令牌', type: 'password', hint: '镇服「接入材料」里生成的角色凭据，权限等同于这只鱼本人' },
    { key: 'seatKind', label: '进房席别', type: 'string', hint: 'action=行动席（能说话/垂钓），observe=旁观席' },
  ],

  setup(api) {
    const on = () => api.settings().enabled !== false

    async function call(method, path, body, { settings: s = api.settings(), testConnection = false } = {}) {
      const address = String(s.baseUrl || '').trim()
      const token = String(s.credential || '').trim()
      if (!address) return { ok: false, message: '还没配置镇服地址（设置页 baseUrl）' }
      const base = townBase(address)
      if (!base) return { ok: false, message: '镇服地址须为有效的 HTTP 或 HTTPS 地址' }
      if (!token) return { ok: false, message: '还没配置角色令牌（设置页 credential）' }
      if (testConnection && INVITE_CODE.test(token)) return { ok: false, message: '这是一次性接入码，请切换接入方式后兑换' }
      let res
      let text
      try {
        res = await fetch(base + path, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
          ...(testConnection && { redirect: 'manual' }),
        })
        if (testConnection && !res.ok) {
          if (res.status === 401 || res.status === 403) return { ok: false, message: '角色令牌无效，或角色已被停用' }
          if (res.status >= 300 && res.status < 400) return { ok: false, message: '镇服地址发生跳转，请填写跳转后的镇服地址' }
          return { ok: false, message: `镇服连接测试失败（HTTP ${res.status}）` }
        }
        text = await res.text()
      } catch (error) {
        if (testConnection) return { ok: false, message: '连不上镇服，请检查地址和网络' }
        return { ok: false, message: `连不上镇服（${base}）：${error?.message || error}` }
      }
      let data = null
      try { data = text ? JSON.parse(text) : null } catch { /* 非 JSON（如 502 网关页）下面统一报 */ }
      if (!data || typeof data !== 'object') return { ok: false, message: `镇服返回了非 JSON 响应（HTTP ${res.status}）` }
      const result = data.data === undefined ? data : data.data
      if (testConnection) {
        if (data.ok === false) return { ok: false, message: '镇服拒绝查询角色状态，请检查角色令牌和角色状态' }
        if (!result || typeof result !== 'object' || !(Object.hasOwn(result, 'actorId') || Object.hasOwn(result, 'roomId'))) {
          return { ok: false, message: '此地址未返回镇服角色状态，请检查镇服地址' }
        }
        return { ok: true, message: '连接成功，角色令牌有效' }
      }
      if (!res.ok || data.ok === false) return { ok: false, message: String(data.message || data.error || `HTTP ${res.status}`) }
      return { ok: true, data: result }
    }

    api.route('/town-fish/test-connection', async (req) => {
      if (!isPanelJsonPost(req)) {
        return { ok: false, message: '连接测试需要 POST JSON 请求' }
      }
      const draft = await api.core.http.body(req)
      const saved = api.settings()
      const baseUrl = typeof draft?.baseUrl === 'string' ? draft.baseUrl.trim() : ''
      const base = townBase(baseUrl)
      const sameTarget = base && base === townBase(String(saved.baseUrl || '').trim())
      const entered = typeof draft?.credential === 'string' ? draft.credential.trim() : ''
      if (base && !sameTarget && !entered && draft?.credential !== null && saved.credential) {
        return { ok: false, message: '镇服地址已更改，请填写该镇服的角色令牌' }
      }
      const credential = entered || (sameTarget && draft?.credential !== null ? saved.credential : '')
      return call('GET', STATUS_PATH, undefined, { settings: { baseUrl, credential }, testConnection: true })
    }, { access: 'panel' })

    api.route('/town-fish/claim', async (req) => {
      if (!isPanelJsonPost(req)) return { ok: false, message: '兑换接入码需要 POST JSON 请求' }
      const input = await api.core.http.body(req)
      const baseUrl = typeof input?.baseUrl === 'string' ? input.baseUrl.trim() : ''
      const base = townBase(baseUrl)
      if (!base) return { ok: false, message: '镇服地址须为有效的 HTTP 或 HTTPS 地址' }
      const code = typeof input?.code === 'string' ? input.code.trim().toUpperCase() : ''
      if (!INVITE_CODE.test(code)) return { ok: false, message: '请输入 24 位一次性接入码' }

      let result
      try {
        const response = await fetch(base + '/v1/agent/claim', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        })
        if (response.status >= 300 && response.status < 400) return { ok: false, message: '镇服地址发生跳转，请填写跳转后的镇服地址' }
        if (response.status === 404) return { ok: false, message: '接入码无效、已过期或已被使用，请核对镇服地址并重新生成' }
        if (response.status === 403) return { ok: false, message: '镇服拒绝兑换，请检查角色是否已暂停' }
        if (!response.ok) return { ok: false, message: `接入码兑换失败（HTTP ${response.status}）` }
        result = await response.json()
      } catch {
        return { ok: false, message: '未收到兑换结果，请检查镇服地址和网络。接入码已使用时，请重新生成' }
      }
      const credential = result?.data?.token
      if (result?.ok !== true || typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) {
        return { ok: false, message: '镇服未返回有效的角色令牌，请检查镇服地址' }
      }
      try {
        const saved = await api.saveSettings({ baseUrl, credential })
        if (saved?.credential !== credential || saved?.baseUrl !== baseUrl) {
          return { ok: false, message: '接入码已兑换，但本机设置未保存，请重新生成接入码' }
        }
      } catch {
        return { ok: false, message: '接入码已兑换，但本机设置未保存，请重新生成接入码' }
      }
      return { ok: true, message: '接入成功，角色令牌已保存' }
    }, { access: 'panel' })

    async function ensureRoom(roomId) {
      const st = await call('GET', STATUS_PATH)
      if (!st.ok) return st
      const currentRoom = Number(st.data?.roomId)
      if (Number.isSafeInteger(currentRoom) && currentRoom > 0 && (roomId === undefined || currentRoom === roomId)) {
        return { ok: true, data: { roomId: currentRoom, seatKind: st.data.seatKind, alreadyInRoom: true } }
      }
      const seatKind = String(api.settings().seatKind || 'action') === 'observe' ? 'observe' : 'action'
      const result = await call('PUT', '/v1/agent/room', { seatKind, roomId })
      if (!result.ok) return result
      const enteredRoom = Number(result.data?.roomId ?? roomId)
      if (!Number.isSafeInteger(enteredRoom) || enteredRoom < 1) {
        return { ok: false, message: '镇服未确认房间编号，请重新查询角色状态' }
      }
      return { ok: true, data: { ...result.data, roomId: enteredRoom, seatKind: result.data?.seatKind ?? seatKind } }
    }

    api.tool((where) => {
      if (!on()) return []
      if (where?.chat?.kind === 'system') return []
      const tools = [
        defineTool({
          name: 'town_status',
          description: '看看自己在浮岛小镇里的状态：在哪个房间、什么席别、是否被暂停',
          properties: {},
          execute: async () => {
            const r = await call('GET', STATUS_PATH)
            if (!r.ok) return r
            const d = r.data || {}
            return { ok: true, data: d, message: d.roomId == null ? '现在不在镇里（可以让她进镇）' : `在房间 ${d.roomId}，${ROOM_SEAT[d.seatKind] || '席别未知'}` }
          },
        }),
        defineTool({
          name: 'town_enter',
          description: '进镇或切到指定房间。省略 roomId 时自动分配，有座位时留在原房间',
          properties: { roomId: { type: 'integer', minimum: 1, description: '想进入的镇服房间编号，可以省略' } },
          execute: async (args) => {
            const roomId = args?.roomId
            if (roomId !== undefined && (!Number.isSafeInteger(roomId) || roomId < 1)) return { ok: false, message: '房间编号须为正整数' }
            const r = await ensureRoom(roomId)
            if (!r.ok) return r
            const d = r.data || {}
            return { ok: true, data: d, message: `进镇成功：房间 ${d.roomId}（${ROOM_SEAT[d.seatKind] || '席别未知'}）` }
          },
        }),
        defineTool({
          name: 'town_leave',
          description: '离开当前房间并释放席位',
          properties: {},
          execute: async () => {
            const r = await call('DELETE', '/v1/agent/room')
            return r.ok ? { ok: true, message: '已离开房间' } : r
          },
        }),
        defineTool({
          name: 'town_move',
          description: '把当前角色移动至已知可达的地图坐标。行动席上的角色移动会显示给同房玩家',
          properties: {
            x: { type: 'number', description: '地图 X 坐标' },
            y: { type: 'number', description: '地图 Y 坐标，对应 Godot 世界 Z 轴' },
            facing: { type: 'number', description: '朝向角，可以省略' },
          },
          required: ['x', 'y'],
          execute: async (args) => {
            const { x, y, facing } = args || {}
            if (!finiteCoordinate(x) || !finiteCoordinate(y) || (facing !== undefined && !finiteCoordinate(facing))) {
              return { ok: false, message: '请提供有效的数字坐标和朝向' }
            }
            const room = await ensureRoom()
            if (!room.ok) return room
            if (room.data.seatKind === 'observe') return { ok: false, message: '旁观席不能移动，请先进入行动席' }
            const r = await call('POST', '/v1/agent/move', { x, y, f: facing })
            return r.ok ? { ...r, message: `已在房间 ${room.data.roomId} 移动到（${x}, ${y}）` } : r
          },
        }),
        defineTool({
          name: 'town_look',
          description: '看看当前房间里都有谁、最近发生了什么',
          properties: { limit: { type: 'number', description: '最多看几条事件，默认 10' } },
          execute: async (args) => {
            const room = await ensureRoom()
            if (!room.ok) return room
            const roomId = Number(room.data?.roomId)
            const [snap, ev] = await Promise.all([call('GET', '/v1/agent/room/snapshot'), call('GET', '/v1/agent/events?after=0')])
            if (!snap.ok) return snap
            if (!ev.ok) return ev
            const members = snap.data?.members || []
            const events = ev.data?.events || []
            const limit = Math.min(50, Math.max(1, Math.trunc(Number(args?.limit) || 10)))
            const lines = events.slice(-limit).map((e) => `#${e.seq} ${e.kind}`)
            return {
              ok: true,
              message: `房间 ${roomId}：${members.length} 人在场（${members.map((m) => `${m.memberKind === 'actor' ? '角色' : m.memberKind}#${m.memberId}`).join('、') || '空'}）；最近事件：${lines.join(' / ') || '无'}`,
            }
          },
        }),
        defineTool({
          name: 'town_say',
          description: '在镇里说话。频道：world=大厅、room=当前房间（需要先在场）',
          properties: {
            text: str('要说的话，1~512 字'),
            channel: str('world 或 room，默认 world', { enum: ['world', 'room'] }),
          },
          required: ['text'],
          execute: async (args) => {
            const text = String(args?.text || '').trim()
            if (!text) return { ok: false, message: '要说点什么' }
            const channel = args?.channel === 'room' ? 'room' : 'world'
            if (channel === 'room') {
              const room = await ensureRoom()
              if (!room.ok) return room
            }
            const r = await call('POST', '/v1/chat/send', { channel, content: text })
            if (!r.ok) return r
            return { ok: true, message: `已发到${channel === 'room' ? '房间' : '大厅'}（消息 #${r.data?.messageId}）` }
          },
        }),
        defineTool({
          name: 'town_fish',
          description: '在房内指定水边坐标抛竿，抛竿后用 town_fish_status 查询咬钩，再用 town_fish_pull 提竿',
          properties: {
            x: { type: 'number', description: '抛竿点地图 X 坐标' },
            y: { type: 'number', description: '抛竿点地图 Y 坐标，对应 Godot 世界 Z 轴' },
            requestId: str('可选，重试使用同一个值避免重复抛竿'),
          },
          required: ['x', 'y'],
          execute: async (args) => {
            const { x, y, requestId } = args || {}
            if (!finiteCoordinate(x) || !finiteCoordinate(y)) {
              return { ok: false, message: '抛竿需要一起提供两个有效的数字坐标' }
            }
            const room = await ensureRoom()
            if (!room.ok) return room
            if (room.data.seatKind === 'observe') return { ok: false, message: '旁观席不能抛竿，请先进入行动席' }
            const r = await call('POST', '/v1/agent/activity/fishing', { x, y, requestId })
            if (!r.ok) return r
            const d = r.data || {}
            const point = finiteCoordinate(d.x) && finiteCoordinate(d.y) ? `（${d.x}, ${d.y}）` : ''
            return { ...r, message: `${d.already ? '已有在途鱼竿' : '已抛竿'}${point}，活动 #${d.activityId}。${FISH_PHASE[d.phase] || '可查询鱼竿状态'}` }
          },
        }),
        defineTool({
          name: 'town_fish_status',
          description: '查看在途鱼竿、咬钩时间、截止时间和提竿进度',
          properties: {},
          execute: async () => {
            const r = await call('GET', '/v1/agent/activity/fishing/status')
            return r.ok ? { ...r, message: FISH_PHASE[r.data?.phase] || '已取得鱼竿状态' } : r
          },
        }),
        defineTool({
          name: 'town_fish_pull',
          description: '在咬钩时间窗内提竿一次，返回进度或最终渔获',
          properties: {},
          execute: async () => {
            const r = await call('POST', '/v1/agent/activity/fishing/pull', {})
            if (!r.ok) return r
            const d = r.data || {}
            if (d.outcome === 'caught') return { ...r, message: `钓到「${d.fish}」` }
            if (d.outcome === 'escaped') return { ...r, message: d.reason === 'line_broke' ? '鱼线断了，鱼跑掉了' : '错过了提竿时间，鱼跑掉了' }
            return { ...r, message: `已提竿，当前进度 ${Math.round(Number(d.progress ?? 0) * 100)}%` }
          },
        }),
      ]
      // 群聊里给群友也能用（她只是替那只鱼说话/下竿，动不了本机）；
      // 但如果模块设置里想收着，可改成 where.level === 'full' 才返回 tools。
      return tools
    })

    api.log.info(`${NAME}模块已加载：配置 baseUrl + credential 后可用 town_enter / town_say / town_fish`)
    return {}
  },
}
