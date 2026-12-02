// 来源：本仓库自研（2026-11-30「主动开口总闸」回归）
// 许可：随插件本体（MIT 口径见 THIRD-PARTY-NOTICES.md）
// 作用：验证 src/core/proactive.js 的总闸语义，以及它在 hub 出站门闸里的接线——
//   总闸关闭时，模块/引擎发起的「她主动冒出来」一律发不出去；回应型发送不受影响；
//   没注入 outboundGuard（旧环境 / 纯测试）时总闸照样生效。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proactiveOn, proactiveBlocked, proactiveState, PROACTIVE_OFF } from '../src/core/proactive.js'
import { normalize } from '../src/core/config.js'
import { createHub } from '../src/chat/hub.js'

process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-proactive-gate-'))

test('没配过 / 配成怪值都当开（老配置行为不变）', () => {
  assert.equal(proactiveOn(undefined), true)
  assert.equal(proactiveOn({}), true)
  assert.equal(proactiveOn({ proactive: null }), true)
  assert.equal(proactiveOn({ proactive: 'off' }), true)
  assert.equal(proactiveOn({ proactive: {} }), true)
})

test('显式 enabled:false 才关，其余值都不当成关', () => {
  assert.equal(proactiveOn({ proactive: { enabled: false } }), false)
  assert.equal(proactiveOn({ proactive: { enabled: 0 } }), true)
  assert.equal(proactiveOn({ proactive: { enabled: 'false' } }), true)
  assert.equal(proactiveBlocked({ proactive: { enabled: false } }), PROACTIVE_OFF)
  assert.equal(proactiveBlocked({}), '')
})

test('面板状态条给出开/关与一句人话提示', () => {
  assert.deepEqual(proactiveState({}), { enabled: true, reason: '', hint: '' })
  const off = proactiveState({ proactive: { enabled: false } })
  assert.equal(off.enabled, false)
  assert.equal(off.reason, 'proactive_disabled')
  assert.match(off.hint, /只有你先说话她才回/)
})

test('config 归一化：默认开；乱填的值不会把总闸悄悄关掉或打开', () => {
  assert.equal(normalize({}).proactive.enabled, true)
  assert.equal(normalize({ proactive: { enabled: false } }).proactive.enabled, false)
  assert.equal(normalize({ proactive: false }).proactive.enabled, true)
  assert.equal(normalize({ proactive: 'off' }).proactive.enabled, true)
})

function makeHub(t, config = {}) {
  const sent = []
  const cfg = {
    enabled: true,
    dryRun: false,
    ownerQQ: '10001',
    stickers: { faces: false, enabled: false },
    voice: { enabled: false, emojiSeparate: true, autoMaxChars: 0, autoChance: 0 },
    files: {},
    cleaning: {},
    ...config,
  }
  const hub = createHub({
    dsh: {},
    getConfig: () => cfg,
    log: { info() {}, debug() {}, warn() {}, error() {}, child() { return this } },
    onebot: {
      call: async (action, params) => { sent.push({ action, params }); return { message_id: 'm' + sent.length } },
      state: 'connected',
    },
    stickers: { library: () => ({ items: [] }), idOf: () => null, random: () => null, sendable: () => null },
    tts: { speak: async () => ({ engine: 'x', file: '' }) },
    buildTools: () => [],
    contextProviders: [],
    onActivity: () => {},
    memoryScore: () => 0,
    isMuted: () => false,
    dislikes: { list: () => [] },
    localApi: {},
    hooks: {},
    availableModels: [],
    capabilitiesOf: () => ({}),
  })
  t.after(() => hub.dispose())
  return { hub, sent, cfg }
}

test('总闸开着（默认）：模块主动发送照旧放行', async (t) => {
  const { hub, sent } = makeHub(t)
  const r = await hub.sendText('private:10001', '刷到一条好玩的', undefined, undefined, undefined, { sourceModule: 'tophub' })
  assert.equal(r.message_id, 'm1')
  assert.equal(sent.length, 1)
})

test('总闸关掉：模块/引擎发起的发送一律返回 null 且真的不发', async (t) => {
  const { hub, sent } = makeHub(t, { proactive: { enabled: false } })
  const r1 = await hub.sendText('private:10001', '碎碎念', undefined, undefined, undefined, { sourceModule: 'purpose' })
  const r2 = await hub.sendSegments('group:20001', [{ type: 'text', data: { text: '分享' } }], '[分享]', { enginePolicy: 'speakup' })
  assert.equal(r1, null)
  assert.equal(r2, null)
  assert.equal(sent.length, 0)
})

test('总闸关掉：回应型发送（不带 sourceModule / enginePolicy）不受影响', async (t) => {
  const { hub, sent } = makeHub(t, { proactive: { enabled: false } })
  const r = await hub.sendText('private:10001', '在的，你说')
  assert.equal(r.message_id, 'm1', '你找她说话，她必须还能回')
  assert.equal(sent.length, 1)
})

test('总闸关掉但没注入 outboundGuard：仍然拦得住（旧环境也要生效）', async (t) => {
  const { hub, sent } = makeHub(t, { proactive: { enabled: false } })
  // 故意不调 setOutboundGuard：改造前这条路完全不判，现在总闸必须在
  const r = await hub.sendText('private:10001', '没人要我说话', undefined, undefined, undefined, { sourceModule: 'diary' })
  assert.equal(r, null)
  assert.equal(sent.length, 0)
})

test('总闸关掉 + 注入了门闸：先被总闸拦，策略源不会被问一次白扣额度', async (t) => {
  const { hub, sent } = makeHub(t, { proactive: { enabled: false } })
  let asked = 0
  hub.setOutboundGuard(() => { asked++; return { action: 'allow' } })
  const r = await hub.sendText('private:10001', '再说一句', undefined, undefined, undefined, { sourceModule: 'bili' })
  assert.equal(r, null)
  assert.equal(asked, 0, '总闸已关时不必再问策略源，避免预占后又释放')
  assert.equal(sent.length, 0)
})
