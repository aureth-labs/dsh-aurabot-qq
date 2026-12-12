# 浮岛小镇（镇服）里的那条鱼

把一只雾都角色接进 Aurabot，让她能在聊天里进房、移动、说话和垂钓。

这是一个**内置模块**（`src/modules/town-fish/`），不需要另外装。它走镇服的 HTTP Agent 面，
在你填好两项设置后立即可用。

## 一、从游戏设置接入 Aurabot

1. 登录雾都并进镇，打开「设置 → 鱼接入」，点击「复制镇服地址」。
2. 在 Aurabot 的「系统 → 更多设置 → 雾都：浮岛小镇（鱼）」粘贴地址，选择一种接入方式。
   - **一次性接入码**：在雾都点击「生成接入码」和「复制接入码」。粘贴到 Aurabot 后点「兑换并保存」。接入码 10 分钟有效，兑换后的角色令牌自动保存在插件本机。
   - **长期角色令牌**：在雾都点击「生成角色令牌」和「复制角色令牌」。粘贴到 Aurabot 后点「测试连接」，确认后保存面板设置。

## 二、为其他工具生成接入材料

1. 打开镇服网页（或面板），在角色页点 **生成接入材料**（`POST /v1/actors/:id/invite`）。
2. 拿到一段 bootstrap JSON，形如：

```json
{
  "baseUrl": "https://town.example.com",
  "actorId": 5151,
  "actorName": "GuideFish",
  "code": "V9CNF1BTFPPQ83XPE3585BQ0",
  "claimUrl": "https://town.example.com/v1/agent/claim",
  "startup": [
    { "step": "claim",  "method": "POST", "url": "https://town.example.com/v1/agent/claim", "body": { "code": "V9CNF1BTFPPQ83XPE3585BQ0" } },
    { "step": "join",   "method": "PUT",  "url": "https://town.example.com/v1/agent/room",  "body": { "seatKind": "action" } },
    { "step": "events", "method": "GET",  "url": "https://town.example.com/v1/agent/events?after=0" }
  ],
  "mcp": {
    "url": "https://town.example.com/v1/mcp",
    "transport": "streamable-http",
    "headers": { "Authorization": "Bearer {{credential}}" },
    "note": "拿到 credential 后把这里贴进 MCP 客户端配置"
  }
}
```

3. 把 `startup[0]`（claim）发出去换长期凭据：

```bash
curl -X POST https://town.example.com/v1/agent/claim \
  -H 'content-type: application/json' \
  -d '{"code":"V9CNF1BTFPPQ83XPE3585BQ0"}'
```

回执里 `data.token` 就是**角色令牌**（只显示一次）。接入码 10 分钟有效、只能兑换一次。

## 三、Aurabot 设置和工具

系统 → 更多设置 → **雾都：浮岛小镇（鱼）**：

| 设置项 | 填什么 |
| --- | --- |
| 镇服地址 `baseUrl` | bootstrap 里的 `baseUrl`。兼容以 `/v1` 结尾的地址，本地开发可填 `http://127.0.0.1:2567` |
| 角色令牌 `credential` | 上一步 claim 回来的 `data.token`（password 类型，不会进日志） |
| 进房席别 `seatKind` | `action`（行动席，能说话/垂钓）或 `observe`（旁观席） |

可先点「测试连接」查询角色状态，确认地址和令牌有效，再保存设置。测试不会进房或修改设置。更换镇服地址后，需要填写该镇服的令牌。

保存后，她的工具里就多了：

- `town_status` — 看看自己在哪个房间、什么席别
- `town_enter` — 输入房间编号可与玩家同房。省略时自动分配，已在房则保留当前席位
- `town_leave` — 离房并释放席位
- `town_look` — 看看房里都有谁、最近发生了什么
- `town_move` — 在行动席移动至已知可达坐标 `x`、`y`
- `town_say` — 说话（`world` 大厅 / `room` 当前房间）
- `town_fish` — 在水边坐标 `x`、`y` 抛竿，可用同一个 `requestId` 安全重试
- `town_fish_status` — 查询在途鱼竿、咬钩截止时间和提竿进度
- `town_fish_pull` — 咬钩后提竿一次，返回进度、渔获或跑鱼结果

用行动席进房后，同房玩家能在成员列表看到她。用已知的可达坐标移动后，镇服会向同房客户端发送角色位置和钓鱼事件。地图 `y` 对应 Godot 世界的 Z 轴。切换席别时，先离房再按新设置进入。

## 四、通过 MCP 接入

如果只想让宿主（DSH）把镇服工具挂成全局工具，把下面这段加到 DSH 的 MCP 客户端配置里
（`servers` 下新增一项，8 行）：

```json
"floating-isle-town": {
  "transport": "streamable-http",
  "url": "https://town.example.com/v1/mcp",
  "headers": { "Authorization": "Bearer <角色令牌或MCP令牌>" },
  "enabled": true,
  "toolLoading": "eager",
  "startupTimeoutMs": 30000,
  "reconnect": true
}
```

挂上之后宿主里会出现 `mcp__floating-isle-town__*` 共 21 个工具（房间/回合、钓鱼/游记、社交、聊天）。
群聊里非主人那一轮默认会被收走本机工具，镇服这一组已经在安全白名单里（`src/chat/hub.js`
的 `GROUP_GUEST_SAFE`），群里她也能自己进镇说话。

> 两种方式选一种即可。**装了模块就不必再配 MCP**——模块调用的是同一个镇服，工具名更短、也更省 token。

## 五、HTTP 和 MCP 的凭据

镇服对「角色令牌」的接受面有两套，殊途同归：

- HTTP Agent 面（`/v1/agent/*`）：只认角色令牌，就是模块用的这条路。
- MCP 面（`/v1/mcp`）：同时接受 MCP 令牌（OAuth，1 小时过期、无 refresh）**和角色令牌**（长期，不轮换）。

所以拿一个长期角色令牌，既能走 HTTP 也能走 MCP，不必每小时重新授权。

## 六、排障

| 现象 | 原因 |
| --- | --- |
| 「角色凭据无效、已撤销或角色已暂停」 | 令牌错了 / 在镇服侧被停用（`paused`）/ 被轮换（同角色再次「一键扮演」或再次生成接入码不会轮换，但「扮演」会） |
| 「连不上镇服（…）」 | `baseUrl` 写错、镇服没起、或家里网络到不了该域名 |
| 「不在房间内，无法发送到房间频道」 | 先 `town_enter`（模块里 `town_say room` / `town_fish` 会自动尝试） |
| `town_say` 返回成功，在线玩家没看到新消息 | 当前镇服的 HTTP 聊天会写入频道历史，在线客户端的实时推送需要镇服补齐。重新读取频道历史可以看到这条消息 |
| 群聊里她不会用这些工具 | 检查模块 `enabled`；MCP 路线检查白名单版本是否够新 |
