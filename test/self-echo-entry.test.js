// 网关上报本号自己发的消息时（reportSelfMessage），只有「群聊里的纯文字、且不是她刚发出去的那条」
// 才补进群聊上下文；其余一律不补，避免重复和噪音。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selfEchoEntry, botSentGroupEntry } from '../src/chat/hub.js'

const msg = (patch = {}) => ({
  kind: 'group', chatId: 'group:1', groupId: '1', userId: '42', nickname: '某人',
  text: '前台说有人找', messageId: '9001', replyId: '', ...patch,
})

test('群聊里的文字补进上下文，并标成本号', () => {
  const e = selfEchoEntry(msg(), { sentIds: new Set() })
  assert.equal(e.nick, '你（本号）')
  assert.equal(e.text, '前台说有人找')
  assert.equal(e.self, true)
  assert.equal(e.mid, '9001')
})

test('私聊不补（私聊有自己的上下文路径）', () => {
  assert.equal(selfEchoEntry(msg({ kind: 'private', chatId: 'private:42' }), { sentIds: new Set() }), null)
})

test('她自己刚发出去的那条不重复补', () => {
  assert.equal(selfEchoEntry(msg(), { sentIds: new Set(['9001']) }), null)
  // 别的 id 不受影响
  assert.ok(selfEchoEntry(msg({ messageId: '9002' }), { sentIds: new Set(['9001']) }))
})

test('没有正文的（纯图片 / 表情）不补', () => {
  assert.equal(selfEchoEntry(msg({ text: '   ' }), { sentIds: new Set() }), null)
  assert.equal(selfEchoEntry(msg({ text: '' }), { sentIds: new Set() }), null)
})

test('消息 id 为 0（取不到）时照常补，不去撞 sentIds', () => {
  const e = selfEchoEntry(msg({ messageId: '0' }), { sentIds: new Set(['0']) })
  assert.ok(e)
  assert.equal(e.mid, '0')
})

test('botSentGroupEntry：常规发出记成 fed=true、nick=你，提取正文和 replyId', () => {
  const e = botSentGroupEntry(
    [
      { type: 'reply', data: { id: 888 } },
      { type: 'text', data: { text: '这张图我确实看到了' } },
    ],
    { botQQ: '10086', messageId: '999', now: 123456, hasUnfed: false },
  )
  assert.deepEqual(e, {
    t: 123456,
    uid: '10086',
    nick: '你',
    text: '这张图我确实看到了',
    at: false,
    mid: '999',
    direct: false,
    replyId: '888',
    images: [],
    stickers: [],
    voicePromise: null,
    voiceText: '',
    self: true,
    fed: true,
  })
})

test('botSentGroupEntry：生成期间有未喂群友插话时保留 fed=false 维持顺序', () => {
  const e = botSentGroupEntry(
    [{ type: 'text', data: { text: '两件事别混' } }],
    { botQQ: '10086', messageId: '1000', hasUnfed: true },
  )
  assert.equal(e.self, true)
  assert.equal(e.fed, false)
})

test('botSentGroupEntry：纯图片/文件/语音转成可读占位，无内容或超长截断正确', () => {
  const media = botSentGroupEntry([
    { type: 'image', data: { file: 'a.png' } },
    { type: 'file', data: { file: 'b.pdf' } },
    { type: 'record', data: { file: 'c.mp3' } },
  ])
  assert.equal(media.text, '[图片] [文件] [语音]')
  assert.equal(botSentGroupEntry([]), null)
  assert.equal(botSentGroupEntry([{ type: 'text', data: { text: '   ' } }]), null)

  const long = botSentGroupEntry([{ type: 'text', data: { text: '字'.repeat(600) } }])
  assert.equal(long.text.length, 500)
})
