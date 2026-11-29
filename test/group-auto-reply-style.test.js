import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalize, mergeFromPanel } from '../src/core/config.js'
import { resolveReplyTargets } from '../src/chat/reply-targets.js'
import { parseReply } from '../src/chat/reply.js'
import { createHub } from '../src/chat/hub.js'

const autoReply = { mid: '-31', uid: '10000001' }
const refs = { 1: { ...autoReply, direct: true }, 2: { mid: '-32', uid: '10000002', direct: false } }
const modes = { quote: ['-31', undefined], mention: [undefined, '10000001'], none: [undefined, undefined], both: ['-31', '10000001'] }

test('默认和旧配置只引用，四项均可保存，部分保存不改变其它群设置', () => {
  for (const raw of [{}, { group: {} }, { group: { autoReplyStyle: 'bad' } }]) assert.equal(normalize(raw).group.autoReplyStyle, 'quote')
  const before = normalize({ group: { wakeWords: ['心软'], proactiveEnabled: false, overrides: { '12345': { engagedEnabled: true } } } })
  for (const mode of Object.keys(modes)) {
    const saved = mergeFromPanel(before, { group: { autoReplyStyle: mode } })
    assert.deepEqual(saved.group, { ...before.group, autoReplyStyle: mode })
    assert.equal(normalize(saved).group.autoReplyStyle, mode)
  }
})

for (const [mode, expected] of Object.entries(modes)) test(`发送目标：${mode} 只改变程序附加，模型引用和正文不改`, () => {
  const options = { autoReply, refs, autoReplyStyle: mode }
  const items = parseReply('前文|||中间 <at:10000002> 后文|||结尾').items
  const original = structuredClone(items)
  const routes = resolveReplyTargets(items, options)
  assert.deepEqual([routes[0].replyId, routes[0].userId], expected)
  assert.ok(routes.slice(1).every(r => !r.replyId && !r.userId))
  assert.deepEqual(items, original)
  for (const text of ['<reply:1>收到', '先说一句|||<reply:1>收到|||后文']) {
    const r = resolveReplyTargets(parseReply(text).items, options)
    const selected = r.find(x => x.replyId)
    assert.equal(selected.replyId, '-31', '模型引用不因开关而删除')
    assert.equal(selected.userId, expected[1], '顺手加的 @ 仍受开关控制')
    assert.equal(r.filter(x => x.replyId || x.userId).length, 1)
  }
  assert.deepEqual(resolveReplyTargets(parseReply('<reply:2>回另一人').items, options).map(r => [r.replyId, r.userId]), [['-32', undefined]])
  const noAuto = resolveReplyTargets(items, { ...options, autoReply: null })
  assert.ok(noAuto.every(r => !r.replyId && !r.userId))
  assert.equal(resolveReplyTargets(parseReply('<reply:9>未知引用').items, options)[0].unresolvedReply, '9')
})

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-auto-style-'))
  const old = process.env.AURABOT_DATA_DIR; process.env.AURABOT_DATA_DIR = dir
  const audio = join(dir, 'voice.wav'); writeFileSync(audio, 'test')
  const cfg = normalize({ enabled: true, dryRun: false, workspaceDir: dir, voice: { enabled: true, autoChance: 0 }, stickers: { enabled: false } })
  const sent = []; let synthFails = false
  const hub = createHub({ dsh: {}, getConfig: () => cfg,
    log: { info() {}, warn() {}, debug() {}, error() {} },
    onebot: { async call(action, params) { if (action.startsWith('send_')) sent.push(params.message); return { message_id: 1 } } },
    moodEffects: () => ({ voice: 1, sticker: 1, delay: 0 }),
    tts: { async speak() { if (synthFails) throw Error('test failure'); return { file: audio, engine: 'test' } } },
  })
  t.after(() => { hub.dispose(); if (old === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = old; rmSync(dir, { recursive: true, force: true }) })
  return { cfg, sent, hub, fail: v => { synthFails = v } }
}

for (const [mode, expected] of Object.entries(modes)) test(`实际投递：${mode} 的文字、模型 @、语音和失败兜底使用同一设置`, async t => {
  const s = setup(t); s.cfg.group.autoReplyStyle = mode
  const deliver = async text => { s.sent.length = 0; await s.hub.deliver('group:555', text, { autoReply }); return s.sent[0] }
  const msg = await deliver('收到')
  assert.deepEqual([msg.find(x => x.type === 'reply')?.data.id, msg.find(x => x.type === 'at')?.data.qq], expected)
  assert.deepEqual(s.hub.replyTargets(parseReply('收到').items, { autoReply }).map(x => [x.replyId, x.userId]), [expected], '精简模块观察到与发送相同的结果')
  const explicitAt = await deliver('前文 <at:10000002> 后文')
  assert.ok(explicitAt.some(x => x.type === 'at' && x.data.qq === '10000002'), '模型自己写的 @ 在任意模式下保留')
  const sameAt = await deliver('<at:10000001> 收到')
  assert.equal(sameAt.filter(x => x.type === 'at' && x.data.qq === '10000001').length, 1, '同一对象不重复 @')
  const voice = await deliver('<voice>听到了</voice>')
  assert.deepEqual(voice.map(x => x.type), ['record'])
  s.fail(true)
  const fallback = await deliver('<voice>听到了</voice>')
  assert.deepEqual([fallback.find(x => x.type === 'reply')?.data.id, fallback.find(x => x.type === 'at')?.data.qq], expected)
  s.sent.length = 0; await s.hub.deliver('private:10000001', '私聊不附加')
  assert.deepEqual(s.sent[0].map(x => x.type), ['text'])
})
