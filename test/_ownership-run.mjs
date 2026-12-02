// 归属绑定的真实自检（不碰真 SnowLuma）：起一个假"机器人"进程，用插件自己的 claimBot 挂上，
// 然后看宿主正常退出 / 被强杀时，假机器人有没有被收走。
// 用法：node test/_ownership-run.mjs [kill|exit]
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const mode = process.argv[2] || 'kill'
const hostScript = fileURLToPath(new URL('./_ownership-host.mjs', import.meta.url))

const alive = (pid) => {
  try {
    const out = execFileSync('tasklist', ['/NH', '/FO', 'CSV'], { windowsHide: true, encoding: 'utf8' })
    return out.split(/\r?\n/).some((line) => {
      const cols = line.split('","')
      return cols.length > 1 && cols[1].replace(/"/g, '').trim() === String(pid)
    })
  } catch (error) {
    return false
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const child = spawn(process.execPath, [hostScript, mode], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
const info = await new Promise((resolve, reject) => {
  let buf = ''
  const timer = setTimeout(() => reject(new Error('内层没报 pid')), 20000)
  child.stdout.on('data', (d) => {
    buf += String(d)
    const line = buf.split(/\r?\n/).find((l) => l.trim().startsWith('{'))
    if (line) {
      clearTimeout(timer)
      resolve(JSON.parse(line))
    }
  })
})

console.log('[1] 内层就绪', info)
await sleep(3000)
console.log(`[2] 挂上 3 秒：机器人 ${alive(info.bot) ? '活着 ✓' : '已经没了 ✗'}，看门狗 ${info.keeper ? alive(info.keeper) ? '在岗 ✓' : '不在 ✗' : '没起来 ✗'}`)
if (!alive(info.bot)) process.exit(1)

if (mode === 'kill') {
  process.kill(info.host, 'SIGKILL') // 硬杀 = 任务管理器结束进程，JS 一行都跑不了
  console.log('[3] 已 TerminateProcess 内层宿主（模拟 DSH 被强杀 / 崩溃）')
} else {
  const code = await new Promise((r) => child.on('exit', (c) => r(c)))
  console.log(`[3] 内层宿主正常退出（code ${code}，走了 exit 钩子）`)
}

for (let i = 0; i < 20; i++) {
  await sleep(1000)
  if (!alive(info.bot)) {
    console.log(`[4] 机器人 ${info.bot} 在 ${i + 1} 秒内被收走 ✓`)
    await sleep(1500)
    const keeperGone = !alive(info.keeper)
    console.log(`[5] 看门狗 ${keeperGone ? '已自行退出 ✓' : '还在（会自己退）'}  pid ${info.keeper}`)
    console.log(mode === 'kill' ? 'RESULT: PASS（强杀兜底生效）' : 'RESULT: PASS（退出钩子生效）')
    process.exit(0)
  }
}
console.log('[4] 20 秒还没收走 ✗ 机器人成了孤儿')
console.log('RESULT: FAIL')
try {
  process.kill(info.bot, 'SIGKILL')
  process.kill(info.host, 'SIGKILL')
} catch (error) {}
process.exit(1)
