// 模块内核的隔离：一个模块坏掉，只记在它自己名下 —— 别的模块照常跑，事件主流程也不许被打断。
// 这一层是模块系统的底线：用户自己写的模块是随便改的地方，一个写坏不能把整个插件带走。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-iso-'))

const { createModules } = await import('../src/core/modules.js')

const warned = []
const quiet = { info: () => {}, debug: () => {}, error: (m) => warned.push(String(m)), warn: (m) => warned.push(String(m)) }
const logger = { ...quiet, child: () => ({ ...quiet, info: () => {}, warn: (m) => warned.push(String(m)) }) }

/** 拿一个干净的模块内核（配置在内存里，不碰磁盘）。 */
function makeKernel(builtins) {
  let cfg = { modules: {}, ext: {}, safeMode: false }
  const mods = createModules({
    ctx: {},
    core: {},
    getConfig: () => cfg,
    setConfig: (next) => { cfg = next },
    logger,
    version: '0.0.0',
    builtins,
  })
  return mods
}

test('内置模块 setup 抛错：只记在它自己名下，别的模块照常启动', async () => {
  const good = { id: 'good', name: '好的', api: 1, setup: (api) => { api.rule(() => '好模块的规则'); return { ok: true } } }
  const bad = { id: 'bad', name: '坏的', api: 1, setup: () => { throw new Error('故意炸一个') } }
  const mods = makeKernel([bad, good])

  await mods.sync()

  assert.equal(mods.has('good'), true, '好的模块不许被坏模块拖累')
  assert.deepEqual(mods.use('good'), { ok: true })
  assert.equal(mods.has('bad'), false, '炸掉的模块不留在运行列表里')
  const list = mods.status()
  const badRow = list.find((m) => m.id === 'bad')
  assert.match(badRow.error, /故意炸一个/, '面板上看得到为什么起不来')
  assert.equal(list.find((m) => m.id === 'good').error, '')
  assert.deepEqual(mods.rules('x'), ['好模块的规则'])
})

test('一个模块的监听器抛错：不打断这一轮事件，后面的模块照样收到', async () => {
  const got = []
  const boom = {
    id: 'boom', name: '会炸的', api: 1,
    setup(api) {
      api.on('message', () => { throw new Error('监听器炸了') })
      api.on('reply', () => { throw new Error('改写出错') })
    },
  }
  const calm = {
    id: 'calm', name: '正常的', api: 1,
    setup(api) {
      api.on('message', (msg) => { got.push(msg.text); return false })
      api.on('reply', (text) => `${text}~`)
    },
  }
  const mods = makeKernel([boom, calm])
  await mods.sync()

  // emit / claim 都不许把异常抛给调用方（收消息的主流程）
  assert.doesNotThrow(() => mods.emit('message', { text: '在吗' }))
  assert.deepEqual(got, ['在吗'], '前一个模块炸了，后一个模块还是要收到')
  await assert.doesNotReject(() => mods.claim('message', { text: '还在吗' }))

  // 改写链：炸掉的那个当没说话，正常的值继续往下走
  assert.equal(await mods.filter('reply', '在呢'), '在呢~')
  assert.equal(mods.filterSync('reply', '嗯'), '嗯~')
})

test('模块拼上下文 / 出规则 / 列工具时抛错：少它这一份，别把整轮搞没', async () => {
  const bad = {
    id: 'bad-context', name: '上下文出错', api: 1,
    setup(api) {
      api.context(() => { throw new Error('拼上下文炸了') })
      api.rule(() => { throw new Error('出规则炸了') })
      api.tool(() => { throw new Error('出工具炸了') })
    },
  }
  const good = {
    id: 'good-context', name: '上下文正常', api: 1,
    setup(api) {
      api.context(() => '好的那段上下文')
      api.rule(() => '好的那条规则')
      api.tool(() => [api.defineTool({ name: 'good_tool', description: '好工具', execute: async () => ({ ok: true }) })])
    },
  }
  const mods = makeKernel([bad, good])
  await mods.sync()

  assert.equal(mods.contextFor({}), '好的那段上下文')
  assert.deepEqual(mods.rules('x'), ['好的那条规则'])
  assert.deepEqual(mods.buildTools({}).map((t) => t.name), ['good_tool'])
})

test('内置源码里有个文件加载不了：记下文件名，别的文件照常能用', async () => {
  const { loadLib, lib, libFailed } = await import('../src/core/modules.js')
  await loadLib()
  assert.ok(lib('core/store.js'), '正常的内部文件拿得到')
  assert.ok(Array.isArray(libFailed), '失败清单是可读的')
})
