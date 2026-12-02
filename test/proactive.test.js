// 主动开口总闸：一个开关管住她所有「自己冒出来说话」的出口。
//   · 纯函数：默认开、显式 false 关、怪值当开
//   · 配置归一化：false 不会被洗掉
//   · 目的引擎：闸门关 → tick 不投递、fire 返回 proactive_disabled
//   · 闸门重开 → 恢复原行为（不能把功能改死）
// 落盘测试全部走 AURABOT_DATA_DIR 隔离。
import { test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let proactiveOn, proactiveState, proactiveBlocked, PROACTIVE_OFF
let createPurpose, normalize
const OWNER = '10000001'
const MIN = 60_000

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-proactive-'))
  ;({ proactiveOn, proactiveState, proactiveBlocked, PROACTIVE_OFF } = await import('../src/core/proactive.js'))
  ;({ createPurpose } = await import('../src/purpose/module.js'))
  ;({ normalize } = await import('../src/core/config.js'))
})

beforeEach(() => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-proactive-'))
})

// ---------- 纯函数 ----------

test('没配过 proactive 时按开处理（老配置行为不变）', () => {
  assert.equal(proactiveOn({}), true)
  assert.equal(proactiveOn({ enabled: true }), true)
  assert.equal(proactiveOn(null), true)
  assert.equal(proactiveOn({ proactive: {} }), true)
  assert.equal(proactiveOn({ proactive: { enabled: 'no' } }), true) // 怪值不误伤
  assert.equal(proactiveBlocked({}), '')
})

test('proactive.enabled === false 才算关', () => {
  assert.equal(proactiveOn({ proactive: { enabled: false } }), false)
  assert.equal(proactiveBlocked({ proactive: { enabled: false } }), PROACTIVE_OFF)
  const s = proactiveState({ proactive: { enabled: false } })
  assert.equal(s.enabled, false)
  assert.match(s.hint, /只有你先说话/)
})

test('配置归一化不会把 false 洗回 true，缺省是 true', () => {
  assert.equal(normalize({}).proactive.enabled, true)
  assert.equal(normalize({ proactive: { enabled: false } }).proactive.enabled, false)
  assert.equal(normalize({ proactive: 'yes' }).proactive.enabled, true)
})

// ---------- 目的引擎 ----------

function makePurposeHub() {
  return {
    lastOwnerChatAt: 0,
    lastBotToOwner: { at: 0, text: '' },
    chatLogDays: () => [],
    chatLogOf: () => [],
    delivered: [],
    turns: [],
    async runSystemTurn(name, title, prompt) { this.turns.push({ name, title, prompt }); return '主人，今天想到一件事想跟你说' },
    async deliver(chatId, text) { this.delivered.push({ chatId, text }); return { missedAt: [] } },
  }
}

function makePurpose(hub, proactive = true) {
  const cfg = normalize({
    enabled: true,
    ownerQQ: OWNER,
    ownerName: '主人',
    proactive: { enabled: proactive },
    speakUp: { enabled: false, awakeFrom: 0, awakeTo: 24, idleMinutes: 30, minIntervalMinutes: 5, maxIntervalMinutes: 5, maxPerDay: 10 },
  })
  cfg.ext = { purpose: { enabled: true, initialDelayMinutes: 1, minMaterials: 0 } }
  return createPurpose({
    getConfig: () => cfg,
    hub,
    log: { info() {}, warn() {}, debug() {} },
    isMuted: () => false,
    mood: () => ({ nudge() {} }),
    memory: () => ({ list: () => [{ id: 'm1', text: '主人喜欢下班后打两把游戏', importance: 0.8, at: Date.now() }] }),
    personaText: () => '',
  })
}

const purposeStateFile = () => join(process.env.AURABOT_DATA_DIR, 'purpose', 'purpose-state.json')

test('总闸关着：目的引擎 tick 不投递、fire 直接挡回', async () => {
  const hub = makePurposeHub()
  const p = makePurpose(hub, false)
  await p.tick()
  await p.tick()
  assert.equal(hub.delivered.length, 0)
  const r = await p.fire('手动')
  assert.equal(r.outcome, PROACTIVE_OFF)
  assert.equal(hub.delivered.length, 0)
})

test('总闸开着：目的引擎到点照常来找你', async () => {
  const hub = makePurposeHub()
  const p = makePurpose(hub, true)
  await p.tick()
  const s = JSON.parse(readFileSync(purposeStateFile(), 'utf8'))
  s.nextFireAt = Date.now() - 1
  writeFileSync(purposeStateFile(), JSON.stringify(s))
  await p.tick()
  assert.equal(hub.delivered.length, 1)
  assert.equal(hub.delivered[0].chatId, `private:${OWNER}`)
})
