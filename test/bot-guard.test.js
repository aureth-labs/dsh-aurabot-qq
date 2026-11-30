// 别的机器人防护（拉黑 / 复读 / 互聊循环）+ 429 兜底的回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalize } from '../src/core/config.js'
import { createBotGuard } from '../src/chat/bot-guard.js'
import { isBusyError } from '../src/core/llm.js'

const quiet = { warn: () => {}, debug: () => {}, info: () => {} }
const withGuard = (over = {}, clock = { now: 1_000_000 }) => createBotGuard({
  getConfig: () => ({ guard: { enabled: true, botIds: ['999'], loopGuard: true, loopWindow: 6, loopRepeat: 3, cooldownSec: 60, ...over } }),
  log: quiet,
  now: () => clock.now,
})

test('拉黑名单里的号一律不理，别人照常', () => {
  const g = withGuard()
  assert.equal(g.note('g1', '999', '随便说').ignore, true)
  assert.equal(g.note('g1', '111', '你好啊').ignore, false)
})

test('复读她刚说过的话会被认出来', () => {
  const g = withGuard()
  g.rememberSelf('g2', '今天天气真好呀')
  assert.equal(g.note('g2', '222', '今天天气真好呀').ignore, true)
  // 短一点的复读也算
  assert.equal(g.note('g2', '333', '今天天气真好').ignore, true)
  assert.equal(g.note('g2', '444', '我要去打游戏了').ignore, false)
})

test('两个号互刷同一句：第三条触发静默，冷静期过后恢复', () => {
  const clock = { now: 1_000_000 }
  const g = withGuard({}, clock)
  assert.equal(g.note('g3', '111', '在吗').ignore, false)
  assert.equal(g.note('g3', '222', '在吗').ignore, false)
  assert.equal(g.note('g3', '111', '在吗').ignore, true, '第三条应该被拦')
  assert.equal(g.note('g3', '333', '完全无关的话').ignore, true, '冷静期里别的号也不理')
  clock.now += 61_000
  assert.equal(g.note('g3', '333', '完全无关的话').ignore, false, '冷静期过后恢复')
})

test('同一个人刷屏不算互聊（人类刷屏不拦）', () => {
  const g = withGuard()
  let blocked = false
  for (let i = 0; i < 8; i++) if (g.note('g4', '111', '666666').ignore) blocked = true
  assert.equal(blocked, false)
})

test('关掉 loopGuard 就只留拉黑和复读', () => {
  const g = withGuard({ loopGuard: false })
  assert.equal(g.note('g5', '111', '在吗').ignore, false)
  assert.equal(g.note('g5', '222', '在吗').ignore, false)
  assert.equal(g.note('g5', '111', '在吗').ignore, false)
})

test('关掉 guard 整层失效', () => {
  const g = withGuard({ enabled: false })
  assert.equal(g.note('g6', '999', '随便说').ignore, false)
})

test('429 / 1305 被判为「等会儿再来」，普通错误不误判', () => {
  assert.equal(isBusyError(new Error('模型报错：429: {"code":"1305","message":"该模型当前访问量过大，请您稍后再试"}')), true)
  assert.equal(isBusyError(new Error('模型报错：too many requests')), true)
  assert.equal(isBusyError(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' })), true)
  assert.equal(isBusyError(new Error('模型报错：invalid request')), false)
  assert.equal(isBusyError(new Error('模型报错：content policy')), false)
})

test('纯图片/表情占位不算刷屏：群里连发几张图不会被判成互聊', () => {
  const g = withGuard()
  // 三个号各发一张图，正文都是 [图片] 这种占位（归一化后一模一样）——不该触发互聊静默
  assert.equal(g.note('g7', '111', '[图片]').ignore, false)
  assert.equal(g.note('g7', '222', '[图片]').ignore, false)
  assert.equal(g.note('g7', '333', '[图片]').ignore, false)
  assert.equal(g.note('g7', '444', '[表情]').ignore, false)
  // 真实文本照旧检测
  assert.equal(g.note('g8', '111', '在吗').ignore, false)
  assert.equal(g.note('g8', '222', '在吗').ignore, false)
  assert.equal(g.note('g8', '111', '在吗').ignore, true, '真实文本仍然按互聊拦')
})

test('配置归一化：兜底与防护的边界值', () => {
  const c = normalize({})
  assert.equal(c.llm.retryTimes, 2)
  assert.deepEqual(c.llm.fallback, [])
  assert.equal(c.guard.enabled, true)
  assert.deepEqual(c.guard.botIds, [])
  assert.equal(c.snowluma.watchFreeze, true)
  const c2 = normalize({ llm: { retryTimes: 99, retryDelayMs: 1, fallback: [{ provider: 'a', model: 'b' }, { provider: 'x' }] }, guard: { botIds: '123,456\n789', loopWindow: 999 } })
  assert.equal(c2.llm.retryTimes, 5, '重试次数封顶 5')
  assert.equal(c2.llm.retryDelayMs, 100, '间隔下限 100ms')
  assert.deepEqual(c2.llm.fallback, [{ provider: 'a', model: 'b' }], '缺字段的备用模型丢掉')
  assert.deepEqual(c2.guard.botIds, ['123', '456', '789'])
  assert.equal(c2.guard.loopWindow, 30)
})
