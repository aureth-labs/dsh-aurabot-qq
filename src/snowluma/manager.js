// [qq-pwsh-fix 2026-11-02] 系统 PATH 里没有 powershell.exe，spawn/execFile 裸名会 ENOENT，改绝对路径。
const PWSH_EXE = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
// SnowLuma 管理：检测主人装好的副本、在后台（不弹窗）启停它、读它的 OneBot 配置、只给机器人号注入。
//
// ⚠ SnowLuma 的 EULA 第 5.4 条：把它「并入第三方安装包或通过自动化脚本部署」需要作者书面授权。
//   所以这里**不下载、不解压、不替主人同意协议**——只管理主人自己下载解压、并在 WebUI 里同意过协议的那一份。
// ⚠ 永远不开 hookAutoLoad；注入前按 /api/processes 返回的 account.uin 核对，只注入机器人号。

import { spawn, execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import net from 'node:net'
import { registerSecret } from '../core/redact.js'
import { classifyQqVersion } from './qq-version.js'
import { snowlumaCompat } from './compat.js'
import { parseProcessLines } from './process-info.js'

// QQ 进程的 exe 路径和文件版本从 PID 查：SnowLuma 的 /api/processes 不返回 path。
// 只用于「老版 QQ」软提示；失败/超时一律当未知，不影响注入。
const pidInfoCache = new Map()
async function processDetails(pids) {
  const list = [...new Set((pids || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
  if (!list.length) return new Map()
  const missing = list.filter((pid) => {
    const hit = pidInfoCache.get(pid)
    return !hit || Date.now() - hit.at > 10 * 60_000
  })
  if (missing.length && process.platform === 'win32') {
    const script = `$ids = ${missing.join(',')}; Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { $p = ''; try { $p = $_.Path } catch {}; $v = ''; if ($p) { try { $v = (Get-Item -LiteralPath $p).VersionInfo.FileVersion } catch {} }; Write-Output ("{0}|{1}|{2}" -f $_.Id, $p, $v) }`
    const text = await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 5000, windowsHide: true }, (error, stdout) => resolve(String(stdout || '')))
    })
    const found = parseProcessLines(text)
    for (const pid of missing) {
      const hit = found.find((x) => x.pid === pid) || { path: '', version: '' }
      pidInfoCache.set(pid, { ...hit, at: Date.now() })
    }
  }
  return new Map(list.map((pid) => [pid, pidInfoCache.get(pid) || { path: '', version: '' }]))
}

async function qqInfoOf(pid) {
  const hit = (await processDetails([pid])).get(Number(pid)) || { path: '', version: '' }
  const version = actualQqVersion(hit.path, hit.version)
  return { version, path: hit.path, ...classifyQqVersion(version, hit.path) }
}

// QQ.exe 是启动器，热更新后它的 FileVersion 仍是 baseVersion（例如 9.9.22）；
// 真实运行版本在 <QQ_NT>\versions\config.json 的 curVersion。面板必须读这个值。
export function actualQqVersion(path, fallback) {
  const p = String(path || '')
  try {
    if (/[\\/]QQ(?:NT|_NT)[\\/]QQ\.exe$/i.test(p) || /[\\/]versions[\\/][^\\/]+[\\/]QQ\.exe$/i.test(p)) {
      const root = /[\\/]versions[\\/]/i.test(p) ? p.replace(/[\\/]versions[\\/].*$/i, '') : dirname(p)
      const cfg = readJsonSafe(join(root, 'versions', 'config.json'))
      const v = cfg?.curVersion || cfg?.baseVersion
      if (v) return String(v)
    }
  } catch (error) {}
  return fallback
}

// SnowLuma 只列出它能接的 QQ NT 进程；老版 QQ（非 NT）不会出现在它的列表里。
// 这里独立扫一遍系统里的 QQ/TIM 进程，只挑出老版的用于提示，不参与注入。
let oldQqCache = { at: 0, list: [] }
async function oldQqProcesses() {
  if (process.platform !== 'win32') return []
  if (Date.now() - oldQqCache.at < 60_000) return oldQqCache.list
  const script = `Get-Process -Name QQ,TIM -ErrorAction SilentlyContinue | ForEach-Object { $p = ''; try { $p = $_.Path } catch {}; $v = ''; if ($p) { try { $v = (Get-Item -LiteralPath $p).VersionInfo.FileVersion } catch {} }; Write-Output ("{0}|{1}|{2}" -f $_.Id, $p, $v) }`
  const text = await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 5000, windowsHide: true }, (error, stdout) => resolve(String(stdout || '')))
  })
  const seen = new Set()
  const list = []
  for (const row of parseProcessLines(text)) {
    // 同一个 QQ 客户端会开多个进程（主进程/辅助进程），按安装路径只报一条
    const key = row.path || `version:${row.version}` || `pid:${row.pid}`
    if (seen.has(key)) continue
    seen.add(key)
    const info = classifyQqVersion(row.version, row.path)
    if (info.nt !== false) continue // 只报老版；NT 的交给 SnowLuma 列表
    list.push({ pid: row.pid, path: row.path, qqVersion: row.version, nt: false, versionLabel: info.label })
  }
  oldQqCache = { at: Date.now(), list }
  return list
}

export const DOWNLOAD_PAGE = 'https://github.com/SnowLuma/SnowLuma/releases/latest'

// [ownership 2026-11-03] SnowLuma 必须活得跟 DSH 一样长：DSH 一退（关窗、崩溃、任务管理器强杀、Ctrl+C）
// 它就跟着退，不能留孤儿继续挂 QQ。按"宿主怎么死"分工，四道保险：
//   1) 正常退出 / Ctrl+C / app.quit → process 退出钩子，同步 taskkill /T 杀整棵树
//      （SnowLuma 自己是 launcher + worker 两层，只杀主 pid 会留下 worker 孤儿）；
//   2) 被 TerminateProcess 硬杀 / 崩溃 → 独立 PowerShell 看门狗进程（默认 3 秒一验），
//      宿主 pid 消失就替宿主杀树；宿主 pid 被系统复用给别的进程时靠"出生时间"认出来，不会误判成活；
//   3) 插件被停用 / 卸载 → dispose() 同步杀树，顺手把看门狗也收走（不然看门狗会等宿主死才动）；
//   4) 上一版留下的孤儿（老代码只 kill 不 kill /T，worker 会挂着）→ 看门狗补杀：
//      同目录跑 index.mjs 的 node.exe 一并清掉。
// ⚠ 看门狗脚本只写 ASCII：Windows PowerShell 5.1 读无 BOM 的 UTF-8 会按 GBK 解释，中文注释乱码有解析风险。
const TASKKILL_EXE = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\taskkill.exe'
const TASKLIST_EXE = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\tasklist.exe'

/**
 * 同步读进程名（30~50ms）。只用来给退出钩子的 "killTreeSync" 做一次防误杀校验：
 * 名单里的 pid 万一早就死了、又被系统复用给别的进程（例如记事本），不能连它一起杀。
 */
function procNameSync(pid) {
  try {
    const out = execFileSync(TASKLIST_EXE, ['/FI', `PID eq ${Number(pid) || 0}`, '/NH', '/FO', 'CSV'], { windowsHide: true, encoding: 'utf8' })
    const m = String(out).match(/^"([^"]+)"/m)
    return m ? m[1].toLowerCase() : ''
  } catch (error) {
    return ''
  }
}

/** 长得像 SnowLuma / 宿主的进程吗（node.exe、electron、DeepSeek Harness.exe）。 */
function looksLikeOurs(pid) {
  const name = procNameSync(pid)
  if (!name) return false // 读不到就当不是（宁可不杀，也不误杀）
  return /node|electron|deepseek|powershell/i.test(name)
}

/** 同步按 pid 递归杀进程树。只用于退出钩子（那里只能跑同步代码）。 */
export function killTreeSync(pid) {
  const p = Number(pid) || 0
  if (!p || p === process.pid) return
  if (!looksLikeOurs(p)) return
  try {
    execFileSync(TASKKILL_EXE, ['/PID', String(p), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } catch (error) {}
}

/** 异步版：面板上停止 / 冻死重启这些地方用，别卡住事件循环。 */
export function killTree(pid) {
  const p = Number(pid) || 0
  if (!p || p === process.pid) return Promise.resolve()
  return new Promise((res) => {
    execFile(TASKKILL_EXE, ['/PID', String(p), '/T', '/F'], { windowsHide: true }, () => res())
  })
}

// 该跟着宿主一起死的 SnowLuma 根 pid；LIVE_KEEPERS: botPid -> 看门狗 pid
const LIVE_BOTS = new Set()
const LIVE_KEEPERS = new Map()

let exitHookReady = false
function armExitHook() {
  if (exitHookReady) return
  exitHookReady = true
  const bye = () => {
    for (const k of LIVE_KEEPERS.values()) {
      try {
        execFileSync(TASKKILL_EXE, ['/PID', String(k), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch (error) {}
    }
    LIVE_KEEPERS.clear()
    for (const p of LIVE_BOTS) killTreeSync(p)
    LIVE_BOTS.clear()
  }
  process.on('exit', bye)
  // 信号来了只清机器人，进程要不要退交给宿主自己的处理器决定
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.on(sig, () => bye())
    } catch (error) {}
  }
  // 注意：不挂 window-all-closed / before-quit —— DSH 关窗但进程留在后台托盘时，
  // 机器人继续跑是主人要的；真退出（app.quit、进程消失）由 exit 钩子和看门狗接管。
}

// 看门狗脚本：宿主没了就把 SnowLuma 整棵树杀掉；SnowLuma 自己先没了就自己退。
// 全 ASCII，见上面的编码说明。
const KEEPER_NAME = '.aurabot-keeper.ps1'
const KEEPER_SCRIPT = String.raw`param([int]$BotPid, [string]$HostPids = '', [string]$BotDir = '', [int]$IntervalSec = 3)
$ErrorActionPreference = 'SilentlyContinue'
$tk = "$env:SystemRoot\System32\taskkill.exe"
$hostId = @()
foreach ($s in ($HostPids -split ',')) {
  $n = 0
  if ([int]::TryParse($s.Trim(), [ref]$n) -and $n -gt 0) { $hostId += $n }
}
if ($BotPid -le 0 -or $hostId.Count -eq 0) { exit 1 }
# 记下宿主进程的出生时间：pid 被系统复用给别的进程时出生时间会变，那也算宿主已经死了
$born = @{}
foreach ($h in $hostId) {
  $p = Get-Process -Id $h
  if ($p) { $born[$h] = $p.StartTime.ToFileTimeUtc() }
}
function Stop-Bot {
  & $tk /PID $BotPid /T /F | Out-Null
  Start-Sleep -Milliseconds 300
  if ($BotDir -ne '') {
    # 兜底：launcher 先没时 worker 会变孤儿，按命令行再清一遍同目录的 index.mjs
    $needle = ($BotDir.TrimEnd('\') + '\index.mjs').ToLower()
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($needle) } | ForEach-Object { & $tk /PID $_.ProcessId /T /F | Out-Null }
  }
}
$botBorn = $null
$b0 = Get-Process -Id $BotPid
if ($b0) { $botBorn = $b0.StartTime.ToFileTimeUtc() }
while ($true) {
  Start-Sleep -Seconds $IntervalSec
  $b = Get-Process -Id $BotPid
  if (-not $b) { exit 0 }
  # bot 的 pid 被系统复用给别的进程：那这个 bot 早就没了，收工（别乱杀不相干的东西）
  if ($null -ne $botBorn) {
    if ($b.StartTime.ToFileTimeUtc() -ne $botBorn) { exit 0 }
  }
  foreach ($h in $hostId) {
    $p = Get-Process -Id $h
    if (-not $p) { Stop-Bot; exit 0 }
    if ($born.ContainsKey($h)) {
      if ($p.StartTime.ToFileTimeUtc() -ne $born[$h]) { Stop-Bot; exit 0 }
    }
  }
}
`

/** 确保看门狗脚本落盘（优先放 SnowLuma 目录的上一层，插件更新不会覆盖掉它；写不进去就退到临时目录）。 */
export function ensureKeeperScript(snowlumaDir) {
  const want = KEEPER_SCRIPT
  const tries = []
  try {
    const near = String(snowlumaDir || '').trim()
    if (near) tries.push(join(dirname(near), KEEPER_NAME))
  } catch (error) {}
  try {
    tries.push(join(tmpdir(), KEEPER_NAME))
  } catch (error) {}
  for (const file of tries) {
    try {
      let have = ''
      try {
        have = readFileSync(file, 'utf8')
      } catch (error) {}
      // 内容对不上就重写：老版本的看门狗脚本（带 12 小时自杀、不校验 pid 复用）必须换掉
      if (have !== want) writeFileSync(file, want, 'utf8')
      return file
    } catch (error) {}
  }
  return ''
}

/**
 * 收拾别人留下的看门狗：插件升级、DSH 重启都会在进程表里留一个盯着同一个 bot 的旧看门狗，
 * 它记的宿主 pid 早就不存在了，留着就是一颗"随时把机器人杀掉"的雷。只清盯着同一个 bot 的那些。
 */
function reapStaleKeepers(botPid) {
  const pid = Number(botPid) || 0
  if (!pid) return
  const mine = Number(LIVE_KEEPERS.get(pid)) || 0
  const script = [
    `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'"`,
    `| Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${KEEPER_NAME}') -and $_.CommandLine -match ('-BotPid\\s+${pid}(\\s|$)') }`,
    '| ForEach-Object { $_.ProcessId }',
  ].join(' ')
  try {
    const out = execFileSync(PWSH_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 8000 })
    for (const s of String(out).split(/\s+/)) {
      const kp = Number(s) || 0
      if (!kp || kp === mine || kp === process.pid) continue
      try {
        execFileSync(TASKKILL_EXE, ['/PID', String(kp), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch (error) {}
    }
  } catch (error) {}
}

/** 起一个看门狗盯住这次启动的 SnowLuma，返回看门狗 pid（0 = 没起来，只剩退出钩子兜底）。 */
export function spawnKeeper({ botPid, dir }) {
  const pid = Number(botPid) || 0
  if (!pid) return 0
  // 宿主链路：插件所在进程 + 它的父进程（Electron 主进程）。任一层消失都算 DSH 死了。
  const hosts = []
  const add = (v) => {
    const n = Number(v) || 0
    if (n > 0 && n !== pid && !hosts.includes(n)) hosts.push(n)
  }
  add(process.pid)
  add(process.ppid)
  if (!hosts.length) return 0
  // 同一个 bot 已经有看门狗就换掉，别叠两个
  const old = LIVE_KEEPERS.get(pid)
  if (old) {
    try {
      execFileSync(TASKKILL_EXE, ['/PID', String(old), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch (error) {}
    LIVE_KEEPERS.delete(pid)
  }
  const file = ensureKeeperScript(dir)
  if (!file || !existsSync(file)) return 0
  reapStaleKeepers(pid)
  try {
    const k = spawn(
      PWSH_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file,
        '-BotPid', String(pid), '-HostPids', hosts.join(','), '-BotDir', String(dir || '')],
      // ⚠ 不能 detached：libuv 在 Windows 上给 detached 子进程加 DETACHED_PROCESS，
      // powershell.exe 在没有控制台时直接退 0、脚本一行都不执行（实测），看门狗等于不存在。
      // 不用 detached 也不影响兜底：Windows 不会因为父进程死就带走子进程，宿主被强杀时看门狗照样活着干活。
      { windowsHide: true, stdio: 'ignore' },
    )
    k.unref()
    const kp = k.pid || 0
    if (!kp) return 0
    LIVE_KEEPERS.set(pid, kp)
    k.on('exit', () => {
      if (LIVE_KEEPERS.get(pid) === kp) LIVE_KEEPERS.delete(pid)
    })
    return kp
  } catch (error) {
    return 0
  }
}

/** 把这个 SnowLuma 挂到宿主身上：进退出钩子的名单 + 派看门狗。 */
export function claimBot(botPid, dir) {
  const pid = Number(botPid) || 0
  if (!pid) return 0
  LIVE_BOTS.add(pid)
  armExitHook()
  return spawnKeeper({ botPid: pid, dir })
}

/**
 * 从监听端口的进程往上找到 launcher 根。SnowLuma 是 launcher + worker 两层
 * （`node.exe ./index.mjs` 再拉起 `node.exe <dir>\index.mjs`），杀要杀根，不然 worker 会变孤儿。
 */
export function findRootPid(pid) {
  const p = Number(pid) || 0
  if (!p) return Promise.resolve(0)
  const script = [
    `$cur = ${p}`,
    'for ($i = 0; $i -lt 5; $i++) {',
    '  $c = Get-CimInstance Win32_Process -Filter "ProcessId=$cur"',
    '  if (-not $c) { break }',
    '  $par = [int]$c.ParentProcessId',
    '  if ($par -le 0 -or $par -eq $cur) { break }',
    '  $q = Get-CimInstance Win32_Process -Filter "ProcessId=$par"',
    '  if (-not $q) { break }',
    '  $line = "$($q.ExecutablePath) $($q.CommandLine)"',
    "  if ($line -notmatch 'snowluma') { break }",
    '  $cur = $par',
    '}',
    '$cur',
  ].join('\n')
  return new Promise((res) => {
    execFile(PWSH_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (e, so) => {
      res(Number(String(so || '').trim()) || p)
    })
  })
}

/** 松手：这个 SnowLuma 不该再跟着宿主死了（已经自己停了 / 要被重启）。 */
export function releaseBot(botPid) {
  const pid = Number(botPid) || 0
  if (!pid) return
  LIVE_BOTS.delete(pid)
  const k = LIVE_KEEPERS.get(pid)
  if (k) {
    LIVE_KEEPERS.delete(pid)
    try {
      execFileSync(TASKKILL_EXE, ['/PID', String(k), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch (error) {}
  }
}

function readJsonSafe(file) {
  try {
    let t = readFileSync(file, 'utf8')
    if (t.charCodeAt(0) === 0xfeff) t = t.slice(1)
    return JSON.parse(t)
  } catch (error) {
    return null
  }
}

/** 主人装好的 SnowLuma 在不在、是什么版本。 */
export function detectInstall(dir) {
  const d = String(dir || '').trim()
  if (!d) return { installed: false, reason: '还没填 SnowLuma 目录' }
  if (/[^\x00-\x7f]/.test(d)) return { installed: false, reason: '目录里有中文，请换成纯英文路径（例如 C:\\Aurabot\\snowluma）' }
  const entry = join(d, 'index.mjs')
  if (!existsSync(entry)) return { installed: false, reason: `在 ${d} 里没找到 index.mjs，请确认解压位置` }
  const nodeExe = join(d, 'node.exe')
  const release = readJsonSafe(join(d, 'release.json')) || {}
  return {
    installed: true,
    dir: d,
    entry,
    nodeExe: existsSync(nodeExe) ? nodeExe : '',
    version: release.version || readJsonSafe(join(d, 'package.json'))?.version || '?',
  }
}

/**
 * 从 SnowLuma 的配置里读出机器人号的 OneBot HTTP / WS 地址和 token。
 * onebot_<uin>.json 是单号覆盖；mode=snapshot 时不叠全局。
 */
export function readOneBotEndpoint(dir, uin) {
  const cfgDir = join(dir, 'config')
  const global = readJsonSafe(join(cfgDir, 'onebot.json'))
  const per = readJsonSafe(join(cfgDir, `onebot_${uin}.json`))
  const sources = per?.mode === 'snapshot' ? [per] : [global, per].filter(Boolean)
  let http = null
  let ws = null
  for (const s of sources) {
    const nets = s?.networks || {}
    const h = (nets.httpServers || []).find((x) => x && x.enable !== false) || (nets.httpServers || [])[0]
    const w = (nets.wsServers || []).find((x) => x && x.enable !== false) || (nets.wsServers || [])[0]
    if (h) http = h
    if (w) ws = w
  }
  const host = (h) => (!h || h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h)
  const out = {
    httpUrl: http ? `http://${host(http.host)}:${http.port}${http.path && http.path !== '/' ? http.path : ''}` : '',
    httpToken: http?.accessToken || '',
    wsUrl: ws ? `ws://${host(ws.host)}:${ws.port}${ws.path && ws.path !== '/' ? ws.path : ''}` : '',
    wsToken: ws?.accessToken || '',
    found: Boolean(http || ws),
  }
  registerSecret(out.httpToken)
  registerSecret(out.wsToken)
  return out
}

/** 从 httpUrl 里拆出 host / port（探端口用）。 */
export function endpointHostPort(url) {
  try {
    const u = new URL(String(url || ''))
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    return u.hostname && port ? { host: u.hostname, port } : null
  } catch (error) {
    return null
  }
}

/** 这个端口现在能不能连上（能连 = 有人在监听）。 */
export function portOpen({ host, port }, { timeoutMs = 800 } = {}) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (done) return; done = true; try { sock.destroy() } catch (error) {} ; resolve(v) }
    const sock = net.connect({ host, port })
    sock.setTimeout(timeoutMs, () => finish(false))
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

/**
 * 网关现在是不是活着（不是"端口有人听"，而是真的能回 OneBot 请求）。
 * 用于判断「已有 SnowLuma 实例可以复用」。
 */
export async function gatewayHealthy(endpoint, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  if (!endpoint || !endpoint.httpUrl) return false
  try {
    const headers = { 'content-type': 'application/json' }
    if (endpoint.httpToken) headers.authorization = `Bearer ${endpoint.httpToken}`
    const r = await fetchImpl(`${endpoint.httpUrl.replace(/\/+$/, '')}/get_login_info`, {
      method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(timeoutMs),
    })
    const j = await r.json().catch(() => null)
    return Boolean(j && (j.status === 'ok' || j.retcode === 0))
  } catch (error) {
    return false
  }
}

/**
 * 启动前的单实例守卫（纯函数）：端口被占用、等待后仍未释放、且网关不健康 → 拒绝启动。
 * 这种情况下继续 spawn 很可能拉起第二套 SnowLuma，两套同时写同一个 messages.db 会写坏数据库。
 */
export function shouldRefuseStart({ portOpen = false, portFree = true, gatewayHealthy = false } = {}) {
  return Boolean(portOpen && !portFree && !gatewayHealthy)
}

/** 等端口释放（上一个 SnowLuma 还在退出）。返回 true = 已释放。 */
export async function waitPortFree(hostPort, { timeoutMs = 20000, intervalMs = 500, isOpen = portOpen } = {}) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, intervalMs))
    if (!(await isOpen(hostPort))) return true
  }
  return !(await isOpen(hostPort))
}

// SnowLuma 认不出号时 uin 可能是 null、'' 或 '0'（注入后才会有真号），都当「认不出」
const uinOf = (p) => {
  const u = String(p?.account?.uin ?? p?.uin ?? '').trim()
  return u === '0' ? '' : u
}

/**
 * 只挑机器人号所在的那个 QQ 进程。识别不出来就返回 null（宁可不注入）。
 *
 * 有的机器上 SnowLuma 的进程列表认不出登录的号（account: null）。这时如果**只有一个**认不出号的 QQ 进程，
 * 就把它当候选返回，并标 `unverified: true`：注入后必须用 OneBot 的 get_login_info 核对是不是机器人号，
 * 不是就撤销、断开（见 host.js 的核对）。已经认出是别的号的进程永远不碰；核对失败过的进程（exclude）也不再试。
 */
export function pickBotProcess(list, botUin, { exclude = [] } = {}) {
  const bot = String(botUin)
  const all = list || []
  const mine = all.filter((p) => uinOf(p) === bot)
  if (mine.length > 1) return { proc: null, reason: '有多个进程声称是机器人号，为安全起见不注入' }
  if (mine.length === 1) return { proc: mine[0], reason: '' }
  const skip = new Set(exclude.map(Number))
  const unknown = all.filter((p) => !uinOf(p) && !skip.has(Number(p?.pid)))
  if (unknown.length === 1) return { proc: unknown[0], reason: '', unverified: true }
  if (unknown.length > 1) return { proc: null, reason: 'SnowLuma 认不出这几个 QQ 进程登录的是哪个号，为安全起见不注入。只开着机器人号那个 QQ 再点一次「接入机器人号」' }
  return { proc: null, reason: '没找到登录机器人号的 QQ 进程' }
}

/** SnowLuma 控制台密码的强度要求（和它自己的规则一致）。返回没满足的那几条，空数组 = 合格。 */
export function passwordProblems(pw) {
  const p = String(pw || '')
  return [
    [p.length >= 10, '至少 10 位'],
    [/[a-z]/.test(p), '要有小写字母'],
    [/[A-Z]/.test(p), '要有大写字母'],
    [/[^A-Za-z0-9\s]/.test(p), '要有符号（比如 ! @ #）'],
    [!/\s/.test(p), '不能有空格'],
  ].filter(([ok]) => !ok).map(([, why]) => why)
}

/** 生成满足 SnowLuma 规则的强密码：≥10 位、有大小写和符号、无空格。 */
export function generatePassword() {
  const b = randomBytes(18).toString('base64url').replace(/[-_]/g, '')
  return `Ab${b.slice(0, 16)}#9!`
}

export function createSnowLumaManager({ getConfig, log, savePassword }) {
  let child = null
  let childPid = 0
  let token = ''
  let tokenAt = 0
  let tokenPw = ''
  let lastAttach = { at: 0, ok: false, message: '' }
  let lowIntegrity = false
  let freezeFails = 0 // 冻死看护：连续探活失败次数
  let lastRestart = 0 // 上次自动重启的时间（5 分钟内不重复折腾）
  // 认不出号、靠事后核对才注入的进程：{ pid, at }；核对发现不是机器人号的进程 pid 记进 rejected，以后不再碰
  let pendingVerify = null
  const rejected = new Set()

  const cfg = () => getConfig().snowluma
  // SnowLuma 自己的默认控制台端口是 5099（开了 Hyper-V 的 Windows 常把它划进保留段）。
  // 插件配置里的 webuiPort 才是真相：控制台请求用它，启动时也用 SNOWLUMA_WEBUI_PORT 传给它
  // （SnowLuma 的 env 覆盖 runtime.json，且不会写回配置，最干净）。
  const port = () => {
    const n = Number(cfg().webuiPort)
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : 15099
  }
  const base = () => `http://127.0.0.1:${port()}`

  async function api(path, { method = 'GET', body, auth = true } = {}) {
    const headers = { 'content-type': 'application/json' }
    if (auth) {
      const t = await login()
      headers['x-snowluma-token'] = t
    }
    const r = await fetch(base() + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) })
    const j = await r.json().catch(() => ({}))
    if (r.status === 401 && auth) token = ''
    if (!r.ok) {
      const e = new Error(j.message || `HTTP ${r.status}`)
      e.status = r.status
      e.body = j
      throw e
    }
    return j
  }

  async function login() {
    const pw = cfg().webuiPassword
    // 密码换了（比如刚重置）就作废旧令牌重新登录
    if (token && tokenPw === pw && Date.now() - tokenAt < 30 * 60_000) return token
    if (!pw) throw Object.assign(new Error('还没在面板里填 SnowLuma 控制台密码'), { status: 0, code: 'no-password' })
    registerSecret(pw)
    const r = await fetch(base() + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: pw }), signal: AbortSignal.timeout(15000),
    })
    const j = await r.json().catch(() => ({}))
    if (!j.success || !j.token) throw Object.assign(new Error(j.message || '登录 SnowLuma 控制台失败'), { status: r.status })
    if (j.mustChangePassword) throw Object.assign(new Error('SnowLuma 要求先在它的控制台里改一次密码'), { status: 403 })
    registerSecret(j.token)
    token = j.token
    tokenPw = pw
    tokenAt = Date.now()
    return token
  }

  async function running() {
    try {
      const r = await fetch(base() + '/api/status', { signal: AbortSignal.timeout(3000) })
      return r.status > 0
    } catch (error) {
      return false
    }
  }

  /**
   * 接管一个已经在跑的 SnowLuma（上一代 DSH 留下的、或主人自己手动开的）：找到它的根 pid，
   * 同样挂上退出钩子和看门狗，这样它也会在 DSH 退出时一起退。
   * 只接管「配置目录里那份」（findRunningPid 会校验路径），别人的进程一律不碰。
   */
  async function adoptRunning({ findRunningPid: probeFindRunningPid } = {}) {
    let pid = 0
    try {
      pid = await (probeFindRunningPid || findRunningPid)()
    } catch (error) {}
    if (!pid) {
      log.debug('有个 SnowLuma 在跑，但不是配置目录里那份，不接管（它不归 DSH 管）')
      return 0
    }
    const root = await findRootPid(pid)
    const keeper = claimBot(root, cfg().dir)
    log.info(`已接管正在跑的 SnowLuma（pid ${root}）${keeper ? '，看门狗已就位' : '，只有退出钩子兜底'}：DSH 一退它就跟着退`)
    return root
  }

  async function start({ probe = {} } = {}) {
    // probe 只给测试注入：生产调用 start() 用真实的端口/网关探针
    const probeRunning = probe.running || running
    const probePortOpen = probe.portOpen || portOpen
    const probeWaitPortFree = probe.waitPortFree || waitPortFree
    const probeGatewayHealthy = probe.gatewayHealthy || gatewayHealthy
    const spawnChild = probe.spawn || spawn
    const inst = detectInstall(cfg().dir)
    if (!inst.installed) return { ok: false, message: inst.reason }
    if (await probeRunning()) {
      // 已经在跑：能接管就接管（挂看门狗 + 退出钩子），否则至少提示一句
      const adopted = await adoptRunning(probe)
      return { ok: true, message: adopted ? `SnowLuma 已经在运行（已接管 pid ${adopted}，DSH 退出会一起退）` : 'SnowLuma 已经在运行' }
    }
    // 上一轮 DSH 退出时 SnowLuma 可能还没退干净：先看网关/端口，别在端口没释放时硬启
    // （硬启会 bind 失败，变成"WebUI 起来了但 OneBot 没监听"，之后所有消息都发不出去）
    // ⚠ botQQ 在配置顶层（snowluma 段里没有），这里要和 endpoint() 用同一个来源
    const ep = readOneBotEndpoint(cfg().dir, getConfig().botQQ)
    if (await probeGatewayHealthy(ep)) {
      log.info('检测到还活着的 SnowLuma 网关，直接复用（不再启动第二个实例）')
      await adoptRunning()
      return { ok: true, message: 'SnowLuma 已经在跑（直接复用）' }
    }
    const hp = endpointHostPort(ep.httpUrl)
    if (!hp) {
      log.debug('启动前探测：读不到 OneBot 地址，直接启动')
    } else if (await probePortOpen(hp)) {
      log.info(`OneBot 端口 ${hp.port} 还被占用（上一个 SnowLuma 还没退干净），等它释放…`)
      const freed = await probeWaitPortFree(hp, { timeoutMs: 20000 })
      if (await probeGatewayHealthy(ep)) {
        log.info('端口释放后网关已经有响应，直接复用')
        await adoptRunning()
        return { ok: true, message: 'SnowLuma 已经在跑（直接复用）' }
      }
      if (shouldRefuseStart({ portOpen: true, portFree: freed, gatewayHealthy: false })) {
        const message = `OneBot 端口 ${hp.port} 被其他程序占用，可能已有另一套 SnowLuma 在运行；为避免双开写坏 messages.db，本次不启动。请先关闭另一个 SnowLuma 或改端口`
        log.warn(message)
        return { ok: false, message }
      }
      if (freed) log.info(`OneBot 端口 ${hp.port} 已释放，开始启动`)
      else log.warn(`OneBot 端口 ${hp.port} 等待结束（可能是别的程序），仍尝试启动`)
    } else {
      log.debug(`启动前探测：${hp.port} 端口空闲、网关没响应，正常启动`)
    }
    const exe = inst.nodeExe || process.execPath
    const env = { ...process.env, SNOWLUMA_HOOK_AUTOLOAD: '0', SNOWLUMA_UPDATE_CHECK: '0' }
    delete env.SNOWLUMA_HOOK_AUTOLOAD_ALL
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    delete env.SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD
    if (!inst.nodeExe) env.ELECTRON_RUN_AS_NODE = '1'
    // 控制台密码全自动：还没有凭据文件（第一次启动 / 刚重置）时，由插件生成强密码交给 SnowLuma 作为初始密码，并自己记住
    if (!existsSync(join(inst.dir, 'config', 'webui.json'))) {
      let pw = cfg().webuiPassword
      if (!pw) {
        pw = generatePassword()
        savePassword?.(pw)
        log.info('已为 SnowLuma 控制台自动生成密码（存在本机配置里，不显示）')
      }
      registerSecret(pw)
      env.SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD = pw
      token = ''
    }
    // 控制台端口：用 env 覆盖，SnowLuma 会按它起 WebUI（不改它的 runtime.json）
    env.SNOWLUMA_WEBUI_PORT = String(port())
    try {
      child = spawnChild(exe, ['./index.mjs'], { cwd: inst.dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: false })
    } catch (error) {
      return { ok: false, message: `启动失败：${error.message}` }
    }
    childPid = child.pid || 0
    // 归属绑定：这个 pid 进退出钩子名单，另派一个看门狗盯着 —— DSH 怎么死它都跟着死
    const keeperPid = claimBot(childPid, inst.dir)
    const relay = (buf) => {
      // 首次启动 SnowLuma 会在控制台打印初始密码：凭据相关的行一律不进日志
      for (const line of String(buf).split(/\r?\n/)) {
        if (!line.trim() || /密码|password|credential|凭据|token/i.test(line)) continue
        // 解压在带低完整性标签的目录里时 SnowLuma 是 Low 完整性，看不到 QQ 进程
        if (/integrity:.*process=Low/i.test(line)) lowIntegrity = true
        else if (/integrity:/i.test(line)) lowIntegrity = false
        if (line.includes('[Event]') || line.includes('[Bridge.Action]')) continue // 别人的聊天内容和接口调用明细不进日志
        log.debug(line.slice(0, 400))
      }
    }
    child.stdout?.on('data', relay)
    child.stderr?.on('data', relay)
    const me = child
    // 起不来是以 error 事件抛的，没人听就是未捕获异常，会把 DSH 整个带走（#135 同类）
    me.on('error', (error) => {
      log.warn('SnowLuma 启动失败：', error.message)
      if (child === me) { child = null; childPid = 0 }
    })
    me.on('exit', (code) => {
      log.warn(`SnowLuma 退出了（code ${code}）`)
      // 重置密码时旧进程晚一步退出：别把刚启动的新进程也当成退出了
      if (child !== me) return
      child = null
      childPid = 0
    })
    log.info(`已在后台启动 SnowLuma（pid ${childPid}，不弹窗口）${keeperPid ? `，看门狗 ${keeperPid}` : '（看门狗没起来，只有退出钩子兜底）'}`)
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      if (await probeRunning()) return { ok: true, message: '已启动' }
      if (!child) return { ok: false, message: 'SnowLuma 启动后马上退出了（看日志里的 SnowLuma 段）' }
    }
    return { ok: false, message: '等了 30 秒控制台还没起来' }
  }

  function stop() {
    if (!child) return { ok: false, message: '不是插件启动的 SnowLuma（或已经停了），请在它自己的窗口里关' }
    const pid = childPid
    child = null
    childPid = 0
    // 先松手再杀：顺序反了的话看门狗会以为宿主把它杀了、又去补杀一遍
    releaseBot(pid)
    killTree(pid)
    return { ok: true, message: '已停止' }
  }

  async function processes() {
    const j = await api('/api/processes')
    const rows = (j.list || []).map((p) => ({
      pid: p.pid,
      name: p.name,
      path: p.path || '',
      injected: Boolean(p.injected),
      connected: Boolean(p.connected),
      loggedIn: Boolean(p.loggedIn),
      status: p.status,
      error: p.error || '',
      uin: String(p.account?.uin ?? p.uin ?? ''),
      nickname: p.account?.nickname || '',
      isBot: String(p.account?.uin ?? p.uin ?? '') === String(getConfig().botQQ),
    }))
    // 版本读取只做软提示：按 PID 缓存 10 分钟，读不到就是未知
    const details = await processDetails(rows.map((row) => row.pid))
    for (const row of rows) {
      const hit = details.get(row.pid) || { path: '', version: '' }
      row.path = row.path || hit.path
      const actualVersion = actualQqVersion(row.path, hit.version)
      const info = classifyQqVersion(actualVersion, row.path)
      row.qqVersion = actualVersion
      row.nt = info.nt
      row.tooOld = Boolean(info.tooOld)
      row.versionLabel = info.label
    }
    return rows
  }

  const QQ_NT_HINT = '如果 QQ 是老版本（非 NT），SnowLuma 注入不了，请升级到 QQ NT 版（9.9 及以上）'
  /** 只给机器人号注入；别的号（主人的主号）碰都不碰。 */
  async function attachBot() {
    const bot = getConfig().botQQ
    let list
    try {
      const j = await api('/api/processes')
      list = j.list || []
    } catch (error) {
      lastAttach = { at: Date.now(), ok: false, message: error.message }
      return lastAttach
    }
    const { proc, reason, unverified } = pickBotProcess(list, bot, { exclude: [...rejected] })
    if (!proc) {
      // 有 QQ 进程但一个都认不出/不匹配时，最常见的原因之一就是老版本 QQ（非 NT）
      const ntHint = list.length && /没看到|认不出|看不到/.test(String(reason || '')) ? `（${QQ_NT_HINT}）` : ''
      lastAttach = { at: Date.now(), ok: false, message: reason + ntHint }
      return lastAttach
    }
    const qq = await qqInfoOf(proc.pid)
    // 老版 QQ 只提示、不拦：仍然尝试注入，失败时把检测到的版本一起说出来
    const versionNote = qq.nt === false
      ? `（检测到 QQ ${qq.version || '版本未知'}，${qq.versionLabel}；SnowLuma 只能注入 NT 版）`
      : qq.tooOld
        ? `（检测到 QQ ${qq.version}，低于 SnowLuma 2.4 要求的 9.9.33，请升级 QQ）`
        : ''
    if (unverified) pendingVerify = { pid: proc.pid, at: Date.now() }
    const note = unverified ? '（SnowLuma 没报账号，连上后会核对是不是机器人号，不是就立刻断开）' : ''
    if (proc.injected && proc.connected) {
      lastAttach = { at: Date.now(), ok: true, message: `机器人号（pid ${proc.pid}）已接入${note}${versionNote}` }
      return lastAttach
    }
    try {
      const r = await api(`/api/processes/${proc.pid}/load`, { method: 'POST' })
      const ok = Boolean(r.success)
      lastAttach = { at: Date.now(), ok, message: ok ? `已给 QQ 进程（pid ${proc.pid}）注入${note}${versionNote}` : `${r.message || '注入失败'}（${QQ_NT_HINT}）${versionNote}` }
      log.info(lastAttach.message)
    } catch (error) {
      lastAttach = { at: Date.now(), ok: false, message: `注入失败：${error.message}（${QQ_NT_HINT}）${versionNote}` }
    }
    return lastAttach
  }

  /**
   * OneBot 连上后核对登录的号。uin 是机器人号：核对通过。不是：撤销那次注入（SnowLuma 支持的话），
   * 记住这个进程以后不再碰。返回 true 表示可以用。
   */
  async function confirmLogin(uin) {
    const bot = String(getConfig().botQQ)
    const pend = pendingVerify
    if (String(uin) === bot) {
      if (pend) {
        pendingVerify = null
        lastAttach = { at: Date.now(), ok: true, message: `已核对：pid ${pend.pid} 登录的就是机器人号 ${bot}` }
        log.info(lastAttach.message)
      }
      return true
    }
    pendingVerify = null
    let undone = false
    if (pend) {
      rejected.add(Number(pend.pid))
      try {
        const r = await api(`/api/processes/${pend.pid}/unload`, { method: 'POST' })
        undone = Boolean(r.success)
      } catch (error) {}
    }
    lastAttach = {
      at: Date.now(),
      ok: false,
      message: `连上的是 ${uin || '未知号'}，不是机器人号 ${bot}，已断开不用${pend ? (undone ? '，并撤销了注入' : `；pid ${pend.pid} 的注入撤不掉，重启那个 QQ 就没了`) : ''}`,
    }
    log.warn(lastAttach.message)
    return false
  }

  /** SnowLuma 的用户协议和隐私说明（全文 + 版本 + 是否还需要同意）。 */
  async function agreements() {
    const j = await api('/api/agreements')
    return {
      version: j.version,
      consentRequired: Boolean(j.consentRequired),
      documents: (j.documents || []).map((d) => ({ id: d.id, title: d.title, version: d.declaredVersion, date: d.effectiveDate, text: d.text })),
    }
  }

  /** 用户在面板里读完协议、点了「我同意」：把同意记到 SnowLuma。 */
  async function consent(version) {
    const r = await api('/api/agreements/record-consent', { method: 'POST', body: { version: String(version || '') } })
    if (r.success) log.info('主人已在面板里同意 SnowLuma 的用户协议和隐私说明')
    return { ok: Boolean(r.success), message: r.success ? '已同意' : r.message || '没记上' }
  }

  /** 找出占着控制台端口、且确实是配置目录里那份 SnowLuma 的进程。 */
  async function findRunningPid() {
    const inst = detectInstall(cfg().dir)
    if (!inst.installed) return 0
    const out = await new Promise((res) => execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true }, (e, so) => res(String(so || ''))))
    const line = out.split(/\r?\n/).find((l) => new RegExp(`127\\.0\\.0\\.1:${port()}\\s+\\S+\\s+LISTENING`).test(l))
    const pid = Number(line ? line.trim().split(/\s+/).pop() : 0)
    if (!pid) return 0
    const path = await new Promise((res) => execFile(PWSH_EXE, ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).Path`], { windowsHide: true }, (e, so) => res(String(so || '').trim())))
    return path.toLowerCase().startsWith(inst.dir.toLowerCase()) ? pid : 0
  }

  /**
   * 重置密码：停掉 SnowLuma → 删掉旧凭据 → 用新密码重新启动。用于之前手动设过密码、插件不知道的情况。
   * pw 不给就生成一个（自动管理）；给了就用它（主人自己定的）。
   */
  async function resetPassword(pw = '') {
    const inst = detectInstall(cfg().dir)
    if (!inst.installed) return { ok: false, message: inst.reason }
    if (child) {
      const pid = childPid
      child = null
      childPid = 0
      releaseBot(pid)
      await killTree(pid)
    } else if (await running()) {
      const pid = await findRunningPid()
      if (!pid) return { ok: false, message: '有一个 SnowLuma 在运行，但不是配置目录里那份，没法替你重置' }
      // 杀要杀 launcher 根，只杀 worker 会留下外层进程占着端口
      const root = await findRootPid(pid)
      releaseBot(pid)
      releaseBot(root)
      await killTree(root)
    }
    for (let i = 0; i < 20 && (await running()); i++) await new Promise((r) => setTimeout(r, 500))
    try { unlinkSync(join(inst.dir, 'config', 'webui.json')) } catch (error) {}
    savePassword?.(pw || generatePassword(), !pw)
    token = ''
    const r = await start()
    return r.ok ? { ok: true, message: pw ? '控制台密码改好了，SnowLuma 已重新启动' : '控制台密码已改成自动管理，SnowLuma 已重新启动' } : r
  }

  /**
   * 主人自己设控制台密码。SnowLuma 在跑、插件知道旧密码：直接调它的改密码接口，不用重启；
   * 否则（旧密码对不上、还没装好）走重置：删掉旧凭据，用这个密码重新启动。
   */
  async function setPassword(pw) {
    const bad = passwordProblems(pw)
    if (bad.length) return { ok: false, message: '密码不合格：' + bad.join('、') }
    const old = cfg().webuiPassword
    if (old === pw) return { ok: true, message: '密码没变' }
    if (old && (await running())) {
      try {
        await api('/api/auth/change-password', { method: 'POST', body: { oldPassword: old, newPassword: pw } })
        savePassword?.(pw, false)
        token = ''
        log.info('SnowLuma 控制台密码改好了（主人自己设的）')
        return { ok: true, message: '控制台密码改好了' }
      } catch (error) {
        log.warn('直接改密码没成功，改用重置：', error.message)
      }
    }
    return resetPassword(pw)
  }

  /** 插件能不能登录控制台（密码对不对）。 */
  async function canLogin() {
    try {
      await login()
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error.message, code: error.code || '' }
    }
  }

  /**
   * 冻死看护：SnowLuma 的已知 bug 是「发消息时整个进程卡死」——进程还在、QQ 也占着，
   * 但 WebUI(5099) 和 OneBot(3000/3001) 全不响应，只能重启。表现就是「她突然彻底不理人」。
   *
   * 只对插件自己启动的那份动手（child 存在），连续 2 次探活失败（约 60 秒）才重启，
   * 5 分钟内最多重启一次。别人手动开的 SnowLuma 一律不碰。
   */
  async function watchFreeze() {
    if (!cfg().watchFreeze) return { ok: true, skipped: '冻死看护关着' }
    if (!child) return { ok: true, skipped: '不是插件启动的实例' }
    if (await running()) { freezeFails = 0; return { ok: true } }
    freezeFails++
    if (freezeFails < 2) return { ok: true, pending: freezeFails }
    if (Date.now() - lastRestart < 5 * 60_000) return { ok: false, message: '刚重启过，先观察一会儿' }
    lastRestart = Date.now()
    freezeFails = 0
    const pid = childPid
    log.warn(`SnowLuma 控制台连续两次没响应（pid ${pid}），判它冻死了，自动重启`)
    child = null
    childPid = 0
    releaseBot(pid)
    await killTree(pid)
    await new Promise((r) => setTimeout(r, 3000))
    if (await running()) {
      // 温和 kill 没反应：整棵树强杀，不然 worker 占着端口起不来
      await killTree(pid)
      await new Promise((r) => setTimeout(r, 1000))
    }
    const r = await start()
    log.info('SnowLuma 自动重启：', r.message)
    return { ok: r.ok, restarted: true, message: r.message }
  }

  return {
    detect: () => detectInstall(cfg().dir),
    /** 版本兼容性：面板据此提示升级（见 ./compat.js） */
    compat: () => snowlumaCompat(detectInstall(cfg().dir).version),
    endpoint: () => readOneBotEndpoint(cfg().dir, getConfig().botQQ),
    running,
    watchFreeze,
    start,
    stop,
    processes,
    /** 系统里 SnowLuma 接不了的老版 QQ（只用于提示） */
    oldQqProcesses,
    attachBot,
    confirmLogin,
    /** 手动点「接入机器人号」时清掉之前核对失败的记录，让主人能重试 */
    clearRejected: () => rejected.clear(),
    agreements,
    consent,
    resetPassword,
    setPassword,
    /** 现在存的控制台密码（面板「显示密码」用，只在本机面板里看得到） */
    password: () => cfg().webuiPassword || '',
    canLogin,
    get ownsProcess() {
      return Boolean(child)
    },
    get lowIntegrity() {
      return lowIntegrity
    },
    get lastAttach() {
      return lastAttach
    },
    webuiUrl: () => base() + '/',
    dispose() {
      // 插件被停用 / DSH 要退出：整棵 SnowLuma 树一起收，看门狗也收掉（不然它要等宿主死才动）
      const pid = childPid
      child = null
      childPid = 0
      // 先杀树再松手：releaseBot 会把 pid 从 LIVE_BOTS 摘掉，先摘就永远杀不到它了（原来就是这顺序，等于漏杀）
      if (pid) killTreeSync(pid)
      for (const p of LIVE_BOTS) killTreeSync(p)
      LIVE_BOTS.clear()
      for (const k of LIVE_KEEPERS.values()) killTreeSync(k)
      LIVE_KEEPERS.clear()
    },
  }
}
