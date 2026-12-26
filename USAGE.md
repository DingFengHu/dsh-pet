# AI 用量面板（自有 fork）

**Shift + 左键点大肥鱼** 弹出 AI 用量面板「大肥鱼食堂 · 饭票小票」，再点一次、按 `Esc` 或点到别处就收起。面板贴在鱼身侧边（右侧放不下放左侧），小尾巴指向鱼脸，不压到鱼；高度随内容收紧，不留空白。点 Codex API / Claude API 那一行展开每个 Key 的花费。字体与配色沿用大肥鱼（上首软糖体、奶油底、深蓝字），订阅额度见底会盖「吃光啦」章。原独立项目 `codex-usage-panel`（C# 浮窗 + 47821 端口 Node 服务）已整合进大肥鱼并移除，不再有外部进程或端口。

收起后 2 分钟内重开会保留已展开的明细。连续隐藏满 2 分钟后，大肥鱼会释放面板窗口，下次打开重新读取用量，明细默认收起。

## 面板内容

| 区块              | 内容                                                                  | 来源                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 订阅额度 · Codex  | 周剩余、5 小时剩余、重置倒计时（纽约时间）、套餐名                    | `codex app-server --stdio` 的 `account/rateLimits/read`（Codex CLI 自己管登录）                                                                       |
| 订阅额度 · Claude | 周剩余、5 小时剩余、重置倒计时                                        | Claude Code CLI 的 `get_usage` 控制请求（不发模型请求）；CLI 读不到时用长期令牌兜底（见下）；都不行时显示上次实时数据（数字变灰）并写明原因与数据时间 |
| Codex API         | 赠送余额 / 赠送总额、本期花费、到期日、按 Key 展开花费 / 请求 / token | OpenAI 组织 Admin Key 读 costs / usage；赠送额度读专用 Chrome 里的 Credit grants 页                                                                   |
| Claude API        | 赠送余额（多笔叠加）、最近到期金额、按 Key 展开                       | 专用 Chrome 里 Claude Console 的同源请求                                                                                                              |
| DeepSeek          | 余额（充值 / 赠送）                                                   | DeepSeek API Key 读 `/user/balance`                                                                                                                   |
| OpenRouter · Jev  | 账户余额 / 总充值；Key 剩余 / 上限、限额周期、UTC 日 / 周 / 月已用     | OpenRouter Key 只读 `GET /api/v1/key` 与 `/api/v1/credits`；账户余额读不到（普通 Key 无权限）时只显示 Key 部分并注明原因                               |

- 面板可见时每 60 秒刷新一次，有来源正在读取时 3 秒后再取。面板关着时每 3 分钟后台预热一次 Codex / Claude 套餐、DeepSeek 与 OpenRouter 余额（不开浏览器标签），点开即是新数；走专用 Chrome 标签的 Codex API 赠送额度与 Claude API 仍只在面板打开时读取。
- Codex API 赠送余额只合计 Credit grants 明细中仍有效的 Available 记录，兼容 `$` 和 `US$`。明确没有赠额或全部到期时显示 $0.00。最近一笔到期后，下次查询会提前刷新。刷新失败时已过期的合计显示「—」和原因，仍可查看本期费用。只有本次运行从未读到赠额页数据时才按配置估算。
- Claude API 按组织全部计费行合计本月费用。换 Key 后，旧 Key 和未归属的费用、请求与 token 会在展开明细的「已归档及其他」中显示。
- 每个来源独立节流与缓存：套餐 1 分钟，API 用量 10 分钟，OpenAI 赠送额度页 6 小时。点刷新按钮可提前读取（各来源仍有最短间隔）。
- 某个来源失败只影响它自己那一块。有旧数据时面板注明数据时间，从未成功时显示错误。专用 Chrome 断开或超时后，下一次到达刷新间隔会重新连接。
- Claude 套餐的 CLI 和长期令牌都失败时，面板会同时显示两层原因，在探针节流期间保留失败提示。

## 凭据与边界

- API Key 一律经 1Password **Hermes-agent 只读 service account**（DPAPI 保护的 `hermes_reader.py`）在用到时读取，只放进程内存，只发往对应官方 API。不读 `TOKEN.txt`，不写盘、不进日志、不经命令行参数（命令行只带条目 ID）。读取失败或密钥失效后，同一条目 30 分钟内不再读 1Password（账户级 1000 次/天额度共用，0.4.3-dfh.24），面板这段时间显示约几分钟后自动重试；密钥被判失效的，显示「已失效，更新 1Password 后约 N 分钟内自动重读」，改完 1Password 想立刻生效就重启大肥鱼。
- 读取器以 `python -I` 隔离模式运行，失败只给笼统错误，不转发 stderr。
- 专用 Chrome（CDP `127.0.0.1:9222`）每次读取自开一个后台标签，用完即关，不碰其他标签，不读 Cookie / 存储。
- 数据路由 `GET /dsh-pet-7340/usage` 只回数字与错误文案，受独立应用的令牌保护；令牌只注入宠物页与 `usage.html` 两个本机渲染页。

## 本机配置

在 DSH 主目录的 `dsh-pet/usage.json`（`~/.dsh/dsh-pet/usage.json`）写非秘密标识。仓库公开，这些本机标识不进代码。缺项时对应来源显示「未配置」。改完重启大肥鱼生效。

```json
{
  "onePassword": {
    "readerDir": "<hermes_reader.py 所在目录>",
    "python": "python",
    "items": {
      "deepseek": "<1Password 条目 ID>",
      "openaiAdmin": "<1Password 条目 ID>",
      "claudeOauth": "<1Password 条目 ID，可选>",
      "openrouter": "<1Password 条目 ID，可选>"
    }
  },
  "claudeConsoleOrg": "<Claude Console 组织 ID>",
  "cdpUrl": "http://127.0.0.1:9222",
  "codexCli": null,
  "claudeCli": null,
  "credits": {
    "codex": { "grantUsd": 200, "resetDay": 1 },
    "claude": { "grantUsd": 200, "expiresAt": "2026-11-07" }
  }
}
```

`credits` 中的 `grantUsd` 用于估算，支持明确填写 0，未填写时默认 200。面板会注明「赠送额度是估算」。Codex 费用从有效赠额的最早发放日开始统计，没有有效发放日时用 `resetDay` 推算本期起点。Claude 套餐的上次实时数据落在同目录 `usage-claude-last.json`（只有额度数字）。

`claudeOauth`（可选）指向存放 `claude setup-token` 长期令牌的 1Password 条目（credential 字段）。这种令牌没有 `user:profile` 权限，读不了额度接口，所以大肥鱼只在 CLI 的 `get_usage` 读不到额度时（限流、CLI 未登录）才用它：发一次最小的模型请求（Haiku、1 个输出 token），从应答头 `anthropic-ratelimit-unified-7d/5h-*` 取额度，最多每 15 分钟一次，会消耗极少量订阅额度。应答头里没有 5 小时窗口时，面板只显示周额度。令牌只在内存里，复制时夹带的换行会被去掉；令牌失效（401/403）时面板提示重新运行 `claude setup-token`。

## 代码位置

- 取数：`dsh-pet/src/host/usage/`（`plan.ts` 套餐、`api-keys.ts` API 用量、`cdp.ts` 专用 Chrome、`openrouter.ts` OpenRouter、`secrets.ts` 1Password、`source.ts` 缓存节流、`config.ts` 配置）
- 路由：`dsh-pet/src/host/routes/usage.ts`
- 面板：`dsh-pet/runtime/electron-helper/usage.html`，窗口 `runtime/electron-helper/main/usage-window.js`
- 快捷键：`runtime/electron-helper/sprite/input.js`（Shift+点击不播点击动画、不计分；同时按 Ctrl 时按「呼出 DSH」处理）

只在独立应用（`D:\App\dsh-pet`）形态完整可用；DSH 插件形态下面板能打开，但数据路由的令牌注入只在独立应用里生效。

# 报警收件箱面板（2026-12-13 起）

**右键大肥鱼 →「报警收件箱」** 弹出报警面板，样式和窗口与用量小票同一套（贴鱼身、尾巴指向鱼脸，再点一次、按 `Esc` 或点到别处就收起）。

收件箱连续隐藏 2 分钟后也会释放窗口。再次打开时，筛选、展开项和滚动位置恢复默认，已保存的审计标记保留。

- 数据：SRE 报警收件箱 `D:\App\task-autofix\sre-wake\` 的 `board.json`。它由巡检计划任务 `Hermes cron failure watch`（`hermes_watch.py`）每分钟重写，汇总 inbox / processing / done 里最新 80 条报警和 Claude 处理会话的结论。契约见那个目录的 `README.md`「看板」一节。目录可在用户根 `~/.dsh/dsh-pet/sre-alerts.jsonc` 里用 `{"dir": "..."}` 覆盖。
- 每行一条报警：状态标签、标题、报警时间（纽约），下面是一两行处理结论。状态：
  - **排队中**：还在 inbox，没被领取
  - **处理中**：Claude SRE 会话在跑
  - **待审计**：会话说已处理，你还没看过
  - **需要你**：会话判断要你决定或操作
  - **未处理完**：会话没处理完（超时、启动失败等）
  - **已解决**：你点过「标为已审计」
  - **旧记录**：2026-12-13 以前由 Orca 处理的，没有会话记录
- 顶部「待处理」只看排队、处理中和等你看的；「全部」看最新 80 条。副标题显示「等你看 N · 处理中 M」；看板超过 5 分钟没更新会标红「巡检已停」。
- 点一行展开报警原文，有两个按钮：「复制接着看的命令」（`cd /d … && claude --resume <uuid>`）和「标为已审计」/「取消审计」。审计标记写在收件箱目录的 `reviewed.json`，不动报警文件，也不影响处理会话。
- 代码：服务 `dsh-pet/src/host/sre-alerts.ts`，路由 `src/host/routes/sre-alerts.ts`，页面 `runtime/electron-helper/alerts.html`（窗口复用 `main/usage-window.js`），菜单 `runtime/electron-helper/sprite/menu.js`。
