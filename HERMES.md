# Hermes 提醒（自有 fork）

这项扩展用于当前 `dsh-pet` 蓝色大肥鱼，不是旧 `dsh-desktop-pet`。保留 DSH 原工作状态、待办、显示设置与物理交互。

## 权限与行为

- 通过已安装 Hermes 的同用户原生发现/认证接口读取运行中的会话与 cron 状态，不启动第二个 Hermes 网关。
- 只显示等待用户处理的请求及新出现的 cron 失败，不把助手正文中的问号当作请求。
- 多条时用**上一条 / 下一条**切换，只改显示，不写任何记录；到最后一条「下一条」变成**知道了**，点它把看过的一起确认（0.4.3-dfh.35 起）。
- **知道了**仅写大肥鱼自己的确认记录，不回答、批准、取消、重跑或暂停 Hermes 任务。
- **查看对话**只在有可靠会话关联时启用，不能关联的执行不得猜造会话。
- 气泡内容与 Claude 提醒同款（0.4.3-dfh.23 起，虎哥 2026-11-14 要求；此前是固定文案，每条都一样）：

  | 情况 | 标题 | 正文 |
  |---|---|---|
  | 提问（clarify） | Hermes 中“对话名”的这个任务需要你决定 | 问题原文，多题逐行 |
  | 审批（approval） | Hermes 中“对话名”的这个任务需要你批准 | 审批说明 + 命令 |
  | 重放缺口下的泛化等待 | Hermes 中“对话名”的这个任务需要你处理 | 有一项请求等待处理，请查看对话。 |
  | 定时任务失败 | Hermes 定时任务失败 · 任务名 | Hermes 记录的失败原因（`last_failure.detail`；投递失败、配置被拦用 `last_delivery_error` / `last_error`） |

  对话没有标题时写“未命名”，读不到正文或原因时退回原来的泛化文案。正文取 Hermes 自己展示给用户的文字（`approval.pending` 的 `description`/`command`、clarify 的 `question`、定时任务记录的失败原因）。失败原因可能是报错原文，批量提问也未经 Hermes 脱敏，所以采集脚本对所有要显示的文字先强制过一遍 Hermes 自带的 `agent.redact.redact_sensitive_text`；这个函数用不了或报错时一律不带文字，气泡退回泛化文案。显示前去掉 Discord 提及和 `[blocked_config…]` 控制标记；单条 600 字（截断带“…”）、整份快照 12 万字封顶，标题里的名字截到 80 字。
- 配置被拦、投递失败的那次运行，Hermes 会同时记一条同时间戳的失败；同一次运行只提醒一条（此前是两条一样的）。
- 仍不输出任务提示词、提问的选项、工具返回和认证票据。凭据只由 Hermes 官方同用户接口在本机处理。
- 初次接入建立 cron 历史基线，不批量弹出既往失败。新请求/失败使用不同稳定标识。
- 来源部分离线时保留未确认提醒，并显示状态可能过期。待办面板及宠物占用锁仍受原规则管理。
- 正文按轻量 Markdown 安全渲染（0.4.3-dfh.28 起，所有推送来源共用 `src/shared/markdown-lite.ts`）：粗体、斜体、代码、列表、`[文字](链接)` 与裸网址可点，点开交给系统浏览器；只建 DOM 节点不写 HTML，链接只放行 http(s)。朗读前转纯文本，不念符号和网址。
- 提醒气泡用女仆风样式（奶油底、蓝色虚线边、胶囊按钮），字体跟随宠物字体设置（默认随包软糖体），不使用假粗体。样式在 `src/shared/hermes-alert-panel.ts` 的 `HERMES_ALERT_CSS`，网页与桌面两端共用。

## 本机接入

在 DSH 主目录的 `dsh-pet/hermes-alerts.jsonc` 配置以下非秘密路径。没有配置时不拉起读取进程。

```json
{
  "python": "<Hermes现有Python解释器绝对路径>",
  "hermesRoot": "<Hermes安装源码绝对路径>",
  "home": "<Hermes数据主目录绝对路径>"
}
```

复用现有 Hermes 环境，不另装 Python 依赖，不复制 API key。路径配置为本机私有文件，不提交个人安装路径。运行数据存于同目录的独立确认状态文件。

## 明确边界

- 使用本机原生 `hermes://open/<session>`，不绕到网页端。注册必须指向正在使用的 Hermes 安装，而非旧开发环境。默认 profile 可跳转，其他 profile 在未验证原生 profile 切换前只提供本地确认，不冒险打开错误会话。
- cron 仅在最后 canonical execution ID 与运行历史精确匹配、失败对应本次运行时提供会话链接。较早的 sticky 失败和纯脚本失败可能没有会话链接。
- 普通审批读取 `approval.pending`，批量提问读取当前 server requests。旧式提问从带 epoch 的事件重放恢复；若事件已被截断但运行状态仍明确等待用户，只显示稳定的泛化等待提醒与过期警告，不调用 activate/resume 干扰会话。
- 本地永久确认记录上限为 2048 条，含首次接入时的 cron 失败基线。剩余 100 条及以下时，虎妞和 Hermes 的现有提醒气泡会显示余量，不额外弹窗或朗读。满额时这两类提醒暂不能确认，未确认项会保留。同批的 Claude、DSH 和 Windows 提醒仍可确认。其它写入失败时暂停，允许重试。
- 看到预警后请联系维护者安排扩容。维护前先退出大肥鱼，在本机备份 `hermes-alerts-state.json`，不要上传含提醒正文的文件，也不要删除或清空历史记录，以免丢失未读提醒或再次收到旧提醒。扩容后重启，额度恢复即可重试。
- 0.4.3-dfh.36 起，提醒状态文件读写统一限制为 16 MiB，仍限 512 条待处理。若回滚到此前的 2 MiB 读取上限版本，请先检查状态文件大小，避免旧版本无法加载。

## 开发与部署

- 源码基线：自有 fork `271d501c948922bf732a9ef9212222032cb503ff`，上游 `e3a2be8`，功能包 0.4.3。
- 执行包目录的 `npm run build`，包含网页和桌面共享核心。不要手改生成的 `shared-core.js`。
- **当前运行形态是独立 exe，不依赖 DSH**（0.4.3-dfh.3 起）：`npm run dist` 产出 `dist-app/win-unpacked/`，镜像到 `D:\App\dsh-pet`，由登录计划任务 `DSH Pet Standalone` 启动。升级见 [INSTALL.md](INSTALL.md)「开机自启」。配置与确认记录仍在 `$DSH_HOME/dsh-pet/`，两种形态通用。
- 独立 exe 用 asar 打包：`scripts/hermes-notification-snapshot.py` 必须同时列在 `electron-builder.yml` 的 `files` 与 `asarUnpack`，`hermes-poll.ts` 的 `unpackedAsarPath` 把路径换成 `app.asar.unpacked`，否则外部 Python 读不到脚本、提醒静默失效。
- 独立 exe 的渲染页是 `file://`（Origin 为 `null`/`file://`）。“知道了”走 HTTP，宿主的同源守卫只认独立模式请求安全层**令牌已核验**的请求（`host/plugin/local-request.ts` 标记），回环地址与本机 Host 检查不放宽。DSH 内走受信桥接管道，不经过这条。
- 若改回 DSH 插件形态：通过 DSH 官方 plugin 安装流程升级，保留上一版精确 tarball 和本机配置备份，并停用独立 exe 的计划任务，避免两只同时出现。
- 相关源码、Python helper 和测试一并打包/验证。
- 升级不恢复此前移除的碎碎念、聊天、余额、睡觉等功能，不替换 Hermes 安装源码。
- 实际验收结果与限制由父仓库 CHANGELOG 和本机交付回执记录。自动测试或源码构建不代表线上提醒已生效。

## 回滚

回滚到 0.4.3-dfh.22 及更早版本前，先停新版，从 `hermes-alerts-state.json` 删掉 `kind` 为 `decision`/`cron` 的 pending 条目（或恢复部署前的备份）：旧版只认固定文案，读到带对话名和原文的条目会整份校验失败，所有提醒都停。

独立 exe：停计划任务，把安装目录换回上一版 `win-unpacked` 备份后再启动；回到 DSH 插件形态则 `dsh plugin --profile desktop add file:<上一版精确 tarball>` 并停用计划任务。DSH 插件形态内：重新安装升级前的精确 dsh-pet tarball，只撤回本次新增的 Hermes 路径配置。确认记录和用户其他宠物配置保留，不整份覆盖旧 profile，不强杀 DSH。

## 虎妞单向转发（0.4.3-dfh.9 起）

虎妞（ChatGPT dots）每次给虎哥回复后，调用专用私有插件「大肥鱼 · 虎妞转发」的唯一工具 `pet_show_message({message_id, text})`，大肥鱼把原文显示在提醒气泡里（标题「虎妞」，按收到顺序，看到最后一条点「知道了」收起）。单向，大肥鱼不回话。0.4.3-dfh.8 读 Hermes 桥接账本的做法是误解需求，已撤销。

- 收件口：`src/host/huniu-inbox.ts`，只听 `127.0.0.1:18781/mcp`，最小 MCP（Streamable HTTP，JSON 响应），精确 Host、拒绝 Origin、Bearer、32 KiB 上限。数据根 `huniu-inbox.key`（64 位 hex，ACL 仅本人/SYSTEM/Administrators）不存在就不监听。
- 消息与 Hermes 提醒共用状态文件 `hermes-alerts-state.json`（kind `huniu`），同 `message_id` 幂等，确认过的不再出现。超过 4000 字截断并标注；待确认上限 512 条，满了工具返回错误而不丢旧消息。
- 隧道：OpenAI Platform 隧道 `dsh-pet-huniu-inbox`，运行密钥仅 Tunnels Read+Use、30 天有效，存 `$DSH_HOME/dsh-pet/tunnel/tunnel.key`（ACL 同上）。`D:\App\dsh-pet-tunnel` 放独立的 tunnel-client 0.0.19 与 `scripts/huniu-inbox-tunnel.py`；隐藏计划任务 `DSH Pet Huniu Tunnel`（pythonw，登录后 1 分钟，之后每 30 分钟重跑，`runtimes connect` 复用已有别名 `dsh-pet-huniu`）。公开状态写 `tunnel/runtime-status.json`。
- ChatGPT 私有插件：隧道连接、无需身份验证（外层是账户隧道授权，内层仍校验本机 Bearer），权限保持默认「允许使用低风险工具」。
- 回滚：停用并删除计划任务，`tunnel-client runtimes stop dsh-pet-huniu`，在 ChatGPT 删除插件，Platform 撤销密钥与隧道；删 `huniu-inbox.key` 后大肥鱼不再监听。

## Claude 与 Windows 计划任务提醒（0.4.3-dfh.10 起）

和 Hermes、虎妞提醒共用同一个气泡面板与本地“知道了”，只显示，不回复、不批准、不重跑任何东西。

**收件目录**：`~/.dsh/dsh-pet/inbox/*.json`，一个事件一个文件（生产者 tmp + rename 原子写入），大肥鱼每 3 秒读一轮，按事件时间顺序写入提醒状态，成功后删文件（某个失败则它和之后的留到下轮）；格式不对的文件直接删。外部提醒去重由生产者负责，点“知道了”不写进永久 dismissed 列表。等决定的事件超过 12 小时、失败事件超过 3 天视为过期丢弃。事件契约见 `src/host/pet-inbox.ts` 的 `inboxEventSchema`。

**Claude（生产者 `scripts/claude-pet-notify.mjs`）**：作为 Claude Code 全局 async hook 部署到 `~/.claude/hooks/pet-notify.mjs`，挂在 `~/.claude/settings.json`：

| hook 事件 | 条件 | 气泡 |
|---|---|---|
| PreToolUse `AskUserQuestion` | 总是 | Claude 要你做决定 + 问题原文 |
| PreToolUse `mcp__ccd_turn__wrap_up` | 带 `ask` | Claude 等你回复 + ask 与 recap |
| Notification `permission_prompt` | 总是 | Claude 等你批准 |
| StopFailure | 定时任务会话 | Claude 定时任务失败 + 错误类型 |
| Stop | 定时任务会话且最终回复含 `[TASK-FAILED] 原因` | Claude 定时任务失败 + 原因 |
| UserPromptSubmit / PostToolUse `AskUserQuestion` | 该会话有未读决定 | 清掉该会话在此之前的决定提醒 |

定时任务会话按 transcript 首条用户消息 `<scheduled-task name="…">` 识别；`[TASK-FAILED]` 必须独占一行开头，约定写在 `~/.claude/CLAUDE.md`。hook 任何异常都静默 exit 0。等你批准权限的提醒没有可靠的“已批准”信号，要等该会话下一条消息或手动点掉。

**Windows 计划任务（`src/host/windows-tasks.ts`）**：每 5 分钟用隐藏的 PowerShell 只读查询根文件夹计划任务的上次结果。首轮只记基线；任务从正常变成失败时提醒一次，持续失败不重复，成功一次后再失败才再提醒。运行中、已禁用、从未运行、被用户终止不算失败；默认排除 `ClaudeOutside-*`、OneDrive/NVIDIA/Zoom/Google/Edge 自更新任务。可选配置 `~/.dsh/dsh-pet/windows-task-watch.jsonc`：`{ "enabled": false }` 关闭，`"exclude": ["^某任务$"]` 追加排除（正则，不分大小写）。状态在 `windows-task-watch-state.json`。

**回滚**：从 `~/.claude/settings.json` 删掉 6 条 `pet-notify.mjs` hook（安装前备份在仓库 ignored `output/claude-hook-install/`），删除 `~/.claude/hooks/pet-notify.mjs`；Windows 巡检写 `{ "enabled": false }`。大肥鱼本体回滚到 dfh.9 前，必须先停新版、从 `hermes-alerts-state.json` 删掉 `kind` 为 `claude`/`claude-fail`/`win-fail` 的 pending 条目（或恢复部署前的备份），否则旧版严格校验读不了状态文件，所有 Hermes/虎妞提醒都会停。
