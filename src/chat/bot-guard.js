// 别的机器人防护：两个 AI 在同一个群里互相对话会无限刷屏（AstrBot 那边叫「大肥鱼互聊」）。
//
// 三道闸，都在群聊里生效：
//   1. 拉黑名单：guard.botIds 里填的 QQ 号，说什么都不理（不进上下文、不触发回复）。
//   2. 复读检测：本条内容和「她自己刚说过的话」几乎一样 → 对面在复读她，直接不理。
//   3. 互聊循环：窗口内同一句话被 ≥2 个不同号重复 ≥loopRepeat 次 → 判定两个机器人在对刷，
//      这个群静默 cooldownSec 秒（期间所有人的消息都不触发回复，只在日志里记一笔）。
//
// 人类刷屏（同一个人连发同一句）不拦：互聊判定要求「重复的这几条来自不同号」。
// 头衔过滤（title-filter）解决「知道对方是机器人」的情况；这里是没挂头衔时的兜底。

const norm = (s) => String(s || '')
  .replace(/\[CQ:[^\]]*\]/g, '') // 去 CQ 码
  .replace(/[\s​-‍﻿]+/g, '')
  .toLowerCase()
  .slice(0, 200)

const WINDOW_MAX = 40

// 占位文本（[图片] [表情] [语音] [分享卡片…]）不算「说了什么」：群里连发几张图，
// 每条都归一化成同一个占位，会被复读/互聊检测误判成两个 AI 在对刷。
const PLACEHOLDER_RE = /^\[[^\]]{0,20}\]$/
const isRealText = (t) => t.length >= 2 && !PLACEHOLDER_RE.test(t)

export function createBotGuard({ getConfig, log, now = Date.now }) {
  const recent = new Map() // gid → [{ t, uid, text }]
  const said = new Map() // gid → [{ t, text }] 她自己说过的话
  const cooldownUntil = new Map() // gid → 时间戳
  const counts = { blockedIds: 0, echoes: 0, loopStops: 0 }

  const cfg = () => getConfig().guard || {}
  const enabled = () => cfg().enabled !== false

  /** 明确拉黑的机器人号。 */
  function isBlockedBot(uid) {
    if (!enabled()) return false
    return (cfg().botIds || []).map(String).includes(String(uid))
  }

  /** 她自己发出去的话记一笔（复读检测要用）。 */
  function rememberSelf(gid, text) {
    const g = String(gid || '')
    const t = norm(text)
    if (!g || !t) return
    const arr = said.get(g) || []
    arr.push({ t: now(), text: t })
    while (arr.length > 10) arr.shift()
    said.set(g, arr)
  }

  /** 这条是不是在复读她刚说的话。 */
  function isEcho(gid, text) {
    const t = norm(text)
    if (t.length < 4) return false
    const arr = said.get(String(gid || '')) || []
    return arr.some((x) => {
      if (now() - x.t > 60_000) return false
      if (x.text === t) return true
      // 一方只是短了一点点（「你好呀」「你好呀~」）也算
      const [a, b] = x.text.length > t.length ? [x.text, t] : [t, x.text]
      return b.length >= 4 && a.startsWith(b) && a.length - b.length <= 3
    })
  }

  /** 记一条群消息，并判断这条要不要当没看见。 */
  function note(gid, uid, text) {
    const g = String(gid || '')
    if (!g || !enabled()) return { ignore: false }
    const t = norm(text)
    const at = now()

    // 1) 拉黑名单
    if (isBlockedBot(uid)) {
      counts.blockedIds++
      return { ignore: true, reason: `机器人 ${uid} 在拉黑名单里` }
    }

    // 还在冷静期：不理，也不记账（冷静期之前的刷屏记录都清掉，免得解除后立刻又判一次）
    const cd = cooldownUntil.get(g) || 0
    if (cd) {
      if (cd > at) return { ignore: true, reason: '互聊冷静期还没过' }
      cooldownUntil.delete(g)
      recent.delete(g)
    }

    // 2) 复读她（纯图片/表情占位不算）
    if (isRealText(t) && isEcho(g, text)) {
      counts.echoes++
      return { ignore: true, reason: `在复读她刚说的话（${String(text).slice(0, 20)}）` }
    }

    // 3) 互聊循环（同样只认真实文本）
    if (isRealText(t) && cfg().loopGuard !== false) {
      const arr = recent.get(g) || []
      arr.push({ t: at, uid: String(uid), text: t })
      while (arr.length > WINDOW_MAX) arr.shift()
      recent.set(g, arr)
      const win = Math.max(2, Math.min(30, Number(cfg().loopWindow) || 6))
      const need = Math.max(2, Math.min(30, Number(cfg().loopRepeat) || 3))
      const slice = arr.filter((x) => at - x.t <= 180_000).slice(-win)
      // 同一句话、来自不同号、达到次数 → 判定互聊
      const byText = new Map()
      for (const x of slice) {
        const row = byText.get(x.text) || { uids: new Set(), n: 0 }
        row.uids.add(x.uid)
        row.n++
        byText.set(x.text, row)
      }
      for (const [txt, row] of byText) {
        if (row.n >= need && row.uids.size >= 2) {
          const sec = Math.max(10, Math.min(86400, Number(cfg().cooldownSec) || 180))
          cooldownUntil.set(g, at + sec * 1000)
          counts.loopStops++
          const why = `检测到机器人在互相对话（「${txt.slice(0, 20)}」在 ${row.uids.size} 个号之间重复 ${row.n} 次），静默 ${sec} 秒`
          log?.warn?.(`群 ${g}：${why}`)
          recent.delete(g) // 清掉旧账：解除冷静期后从干净状态重新开始
          return { ignore: true, reason: why }
        }
      }
    }

    return { ignore: false }
  }

  return {
    note,
    isBlockedBot,
    rememberSelf,
    /** 手动解除某个群的冷静期（面板 / 主人命令用） */
    resume: (gid) => cooldownUntil.delete(String(gid || '')),
    /** 某个群要静默到什么时候（0 = 没静默） */
    cooldownOf: (gid) => cooldownUntil.get(String(gid || '')) || 0,
    clear: () => { recent.clear(); said.clear(); cooldownUntil.clear() },
    stats: () => ({ ...counts, cooling: cooldownUntil.size }),
  }
}
