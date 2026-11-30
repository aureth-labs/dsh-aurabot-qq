// 主动开口总闸。
//
// 这里只管一件事：她「不等你说话、自己冒出来发东西」的所有出口，统一走这一个判断。
// 关掉之后：不碎碎念、不日记、不分享、不主动评论、不群里插话、不主动私信、不起话题、不写字。
// 你主动找她，她照常回——那条路径不经过本模块（回消息不是「主动」）。
//
// 之前的问题：每个功能各有一个开关（speakUp / purpose / bili.share / diary / qzone-social …），
// 想让她安静得像个人，得挨个去关，漏一个就半夜冒泡。现在只留一个总闸，子开关原样保留。

/** 总闸是否打开。没配过 / 配成怪值都当开（保持老配置行为不变）。 */
export function proactiveOn(config) {
  const gate = config?.proactive
  if (!gate || typeof gate !== 'object') return true
  return gate.enabled !== false
}

/** 被拦时给日志/面板用的原因码 */
export const PROACTIVE_OFF = 'proactive_disabled'

/** 统一判断：开着返回 ''，关着返回原因码。写成 `if (blocked(config)) return` 即可。 */
export function proactiveBlocked(config) {
  return proactiveOn(config) ? '' : PROACTIVE_OFF
}

/** 面板状态条要的展示信息：开关 + 为什么现在不发 */
export function proactiveState(config) {
  const on = proactiveOn(config)
  return {
    enabled: on,
    reason: on ? '' : PROACTIVE_OFF,
    hint: on ? '' : '主动开口总闸已关闭：她不会主动找你，只有你先说话她才回',
  }
}
