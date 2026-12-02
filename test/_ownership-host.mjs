// 假"宿主 + 机器人"：机器人是一个 Start-Sleep 300 的 powershell，用插件自己的 claimBot 挂上归属。
// mode=kill：宿主被外层强杀，只有看门狗能救（验证第 2 道保险）；
// mode=exit：宿主 6 秒后自己退，走 exit 钩子（验证第 1 道保险）。
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { claimBot } from '../src/snowluma/manager.js'

const mode = process.argv[2] || 'kill'
const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const fakeDir = join(tmpdir(), 'aurabot-own-test', 'snowluma')
mkdirSync(fakeDir, { recursive: true })

const bot = spawn(ps, ['-NoProfile', '-Command', 'Start-Sleep -Seconds 300'], { windowsHide: true, stdio: 'ignore' })
const keeper = claimBot(bot.pid, fakeDir)
process.stdout.write(JSON.stringify({ host: process.pid, ppid: process.ppid, bot: bot.pid, keeper }) + '\n')

if (mode === 'exit') setTimeout(() => process.exit(0), 6000)
setInterval(() => {}, 1000)
