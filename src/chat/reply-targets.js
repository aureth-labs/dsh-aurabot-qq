/**
 * Resolve reply markers using the same numbered-message snapshot as the prompt.
 * Pure: does not send messages, look up members, or change the parsed items.
 * userId also applies to the text fallback when voice synthesis fails.
 */
export function resolveReplyTargets(items, { refs = {}, autoReply, autoReplyStyle = 'quote', canSendSticker = () => true } = {}) {
  const quote = autoReplyStyle === 'quote' || autoReplyStyle === 'both'
  const mention = autoReplyStyle === 'mention' || autoReplyStyle === 'both'
  const explicit = items.some(item => item.replyTo)
  const first = items.findIndex(item => ['text', 'voice', 'image'].includes(item.kind) ||
    (item.kind === 'sticker' && canSendSticker(item.value)))
  return items.map((item, index) => {
    const selected = item.replyTo ? refs[item.replyTo] : (!explicit && index === first ? autoReply : null)
    return {
      // 模型指定的引用保留；设置只控制程序补的引用和提醒。
      replyId: item.replyTo || quote ? selected?.mid : undefined,
      userId: mention && selected && (selected.direct || autoReply?.uid === selected.uid) ? selected.uid : undefined,
      sourceUserId: selected?.uid,
      unresolvedReply: item.replyTo && !selected?.mid ? String(item.replyTo) : undefined,
    }
  })
}
