# 定制变更记录

## 2026-12-23 双击图标能救回渲染进程已死的宠物（0.4.3-dfh.34）

- 现象：2026-12-23 大肥鱼“不见了”，双击桌面图标也叫不出来。主进程还在，但宠物窗口的渲染进程已经没了，只剩一个透明空壳；召回只会显示和置顶这个空壳，日志里是 `Render frame was disposed before WebFrameMain could be accessed`。渲染进程何时、为何退出没有直接记录；前一晚系统多次报虚拟内存不足，很可能是诱因。
- 改动：召回（再次双击桌面图标、托盘「位置复原」）先查渲染进程是否还活着，有死掉的、或一个宠物窗口都不剩，就关掉宠物窗口重新建，并在日志留一行。
- 不变：不做自动重建，只在用户召回时触发；渲染进程正常时召回行为与原来一致；「隐藏/显示宠物」不触发重建。

## 2026-12-22 剪映运行时自动静音（0.4.3-dfh.33）

- 需求：剪映开着时，大肥鱼的消息全部静音，语音提醒也暂停。
- 改动：桌面端每次要出声前先问宿主 `GET /voice/quiet`；`JianyingPro.exe` 在运行就不出声，包括推送气泡朗读（Hermes / Claude / DSH / Windows / 虎妞）、待办和碎碎念朗读、点击音效。气泡照常弹出，显示时长不变。
- 关掉剪映后最多 3 秒恢复；静音期间的消息不补念。不改「语音播报」开关。
- 只剩托盘进程 `JianyingProTray.exe` 不算运行。查进程失败时照常出声，并在日志留一行。
- 没有常驻轮询：只在快出声、或鼠标移到鱼身上时查一次进程列表，3 秒内复用结果。
- 不受影响：对话面板里手动点喇叭的朗读；网页端的点击音效。打开剪映时已经在合成或在念的那一句会念完。

## 2026-12-13 右键菜单新增「报警收件箱」面板（0.4.3-dfh.32）

- 需求：报警改由 Claude 处理后（SRE 收件箱），老大想在大肥鱼里直接看报警列表和处理状态，不用翻 Discord 私信。
- 改动：右键菜单「待办事项」下面加「报警收件箱」，弹出与用量小票同款的贴鱼身面板。每条报警一行，带状态标签（排队中 / 处理中 / 待审计 / 需要你 / 未处理完 / 已解决 / 旧记录）、标题、时间和处理结论；点开看原文，可复制 `claude --resume` 命令、标为已审计。「待处理」/「全部」两个筛选。
- 数据：只读收件箱巡检脚本每分钟写的 `board.json`；审计标记写同目录 `reviewed.json`。新路由 `GET /sre-alerts`、`POST /sre-alerts/review`（写需令牌，只有面板页拿得到）。
- 审计按钮按 text/plain 简单请求发 POST，避开 CORS 预检；`reviewed.json` 读失败时不写，避免把已有标记清空。
- 用量面板窗口 `usage-window.js` 改成可传页面、宽度和高度上报前缀，两个面板共用；用量面板行为不变。

## 2026-12-11 复制图标挪回按钮行最右端（0.4.3-dfh.31）

- 用户反馈：dfh.30 把复制放到右上角后，按钮行只剩两个按钮，看着缩在左边、变小了。
- 改动：「查看对话」「知道了」的样式和位置恢复原样；复制图标放回同一行，靠最右端，小圆形、半透明，悬停变深；标题不再为图标让位。

## 2026-12-11 「复制」改成气泡右上角小图标（0.4.3-dfh.30）

- 用户反馈：按钮行里的「复制」太大，挡操作。
- 改动：复制改为气泡右上角的小图标（两张叠放的纸），平时半透明，鼠标悬停才变深；点后图标变成绿色对勾 1.5 秒，失败显示红色叉。按钮行只留「查看对话」「知道了」。复制内容和写剪贴板方式不变。

## 2026-12-11 提醒气泡文字可选中复制，新增「复制」按钮（0.4.3-dfh.29）

- 现象：虎妞、Claude、DSH 等推送气泡里的字拖鼠标选不中，没法复制。
- 原因：桌面窗口全局 `user-select: none`（防拖宠物时误选），提醒面板继承了它；右键菜单又被屏蔽。
- 改动：提醒气泡的标题和正文单独放开 `user-select: text`，可直接拖选后 Ctrl+C。按钮行新增「复制」，一键把「标题 + 正文」写进剪贴板：正文去掉 Markdown 符号，`[文字](链接)` 写成「文字（链接）」，网址不丢；点完按钮显示「已复制」1.5 秒。桌面端经主进程 `clipboard.writeText` 写入（新 IPC `pet:copy-text`，只认宠物窗口、限长 2 万字），不依赖窗口焦点；网页端用 `navigator.clipboard`。
- 拖选时窗口不翻穿透：在文字上按下左键到松手期间挂「拖选租约」（复用拖宠物的 `dragging` 标记），光标拖出气泡也不会把松手落到下面的窗口。链接不再是拖拽源，拖选结束在链接上不会误开链接。
- 不变：「查看对话」「知道了」、朗读、链接单击行为。

## 2026-12-11 推送气泡按 Markdown 显示，朗读不念符号（0.4.3-dfh.28）

- 现象：虎妞转来的消息在气泡里露出 `**Absolute Power Electric**` 的星号，链接显示成 `[查看原邮件](https://mail.google.com/...)` 原文；语音朗读也把星号念出来。
- 改动：新增 `src/shared/markdown-lite.ts`，气泡正文与朗读共用一份解析。气泡里粗体、斜体、行内代码、标题、引用、列表（含任务列表）按格式显示，`[文字](链接)` 和裸网址变成可点的链接，点了用系统默认浏览器打开（桌面端仍经主进程再校验协议），气泡窗口自身不跳转。朗读前先转成纯文本：不念 `* _ ` # >` 等符号，链接只念文字，裸网址念「链接」，代码块不念。DSH 对话完成的系统通知正文也先去掉符号。
- 入口：虎妞转发、Claude 等你决定 / 定时任务失败（`[TASK-FAILED]`）、DSH、Windows 计划任务、Hermes 提醒都走同一个提醒面板和同一次朗读调用，全部生效。
- 安全：只用 `createElement` / `textContent` 建节点，从不写 `innerHTML`，正文里的 HTML 标签一律当文字显示；链接只放行无账号密码的 http(s)，`javascript:`、`data:`、`file:` 等降级成纯文字。单测含 XSS 用例和截图原文。
- 不变：提醒 id、确认记录、「查看对话」「知道了」按钮与朗读开关。

## 2026-12-06 修复 Codex API 赠送额度读取超时

- OpenAI 账单页使用 `US$` 和新版表头时，现在能识别实际额度明细，不再一直等待旧格式。

## 2026-11-26 托盘菜单字号调小，点别处立刻关闭（0.4.3-dfh.27）

- 现象：dfh.26 的自绘托盘菜单字号偏大；右键弹出后点别处不关，必须点某一项才消失。
- 原因：关闭只靠窗口失焦（blur），而 Windows 常常不把前台焦点给这个弹窗（右键后要先读配置、建窗口，前台授权已过），失焦事件就不会来。
- 改动：字号 14px → 12px（与 Windows 系统菜单 9pt 一致，175% 屏上约 21 物理像素），行高 32 → 28，宽度 240 → 200。关闭改为不依赖焦点：弹窗铺满光标所在屏（含任务栏），背景几乎全透明但能接住点击，菜单画在光标处；点到菜单外任何位置立即关闭（和系统菜单一样，这一下点击被菜单吃掉）。拿到焦点时 Esc、切到别的窗口也关。去掉 dfh.26 的「鼠标移出 / 8 秒」兜底。
- 已知限制：点在另一块屏上时，只有菜单拿到了焦点才会关（那块屏不在弹窗覆盖范围内）。
- 也试过回到 Electron 原生菜单：强制缩放改成主屏的 1.75 后原生菜单字号正常，但混合缩放（主屏 175%、副屏 125%）下副屏坐标失去线性，宠物跨屏定位会出错，所以放弃。

## 2026-11-26 托盘右键菜单字太小：Windows 改用自绘菜单（0.4.3-dfh.26）

- 现象：高 DPI 屏（主屏 175%）上，右下角托盘图标的右键菜单字小得看不清。
- 原因：应用为了宠物定位把 Chromium 的设备缩放强制成 1（`--force-device-scale-factor=1`）。Windows 上 Electron 的托盘菜单由 Chromium 自己绘制，也按 1 倍画；菜单 API 不能单独调字号。
- 改动：Windows 上托盘右键改弹自绘菜单（`runtime/electron-helper/main/tray-menu-window.js` + `tray-menu.html`），按宠物缩放（同用量面板）放大，14px 字号 × 1.75；跟随系统深浅色；点到别处、按 Esc 或点了某项就关，上下键 + 回车可选。每次右键现读配置，勾选和「隐藏/显示宠物」文字都是当下的。
- 不变：菜单项和行为与原来一致；macOS / Linux 仍用 Electron 原生菜单。

## 2026-11-21 托盘加「位置复原」「隐藏/显示宠物」，再次双击图标召回（0.4.3-dfh.25）

- 现象：2026-11-21 大肥鱼又“不见了”。这次没出屏：窗口还带着置顶标记，但在 Z 序里沉到了 moomoo、Discord、Claude 下面，被盖住。上游因为会打断全屏游戏和截图，默认关掉了定时重新置顶的看门狗（`TOPMOST_WATCHDOG_ENABLED = false`），沉底后没有自动恢复的路。
- 改动：新增 `runtime/electron-helper/main/recall.js`。托盘右键菜单多两项：「位置复原」显示窗口、重新钉进置顶带（`setAlwaysOnTop`，即 HWND_TOPMOST），再回到初始位置（同宠物右键「回到初始位置」，正被拖着的不动）；「隐藏宠物」/「显示宠物」切换，显示时一并重新置顶，位置不动。宠物已在运行时再次双击桌面图标，等同「位置复原」（原来只记一行日志后忽略）。
- 不变：隐藏只在本次运行内有效，不写配置，重启后照常显示；置顶看门狗仍关闭；宠物勾选项与「退出」行为不变。

## 2026-11-14 1Password 读取失败或密钥失效后冷却 30 分钟（0.4.3-dfh.24）

- 现象：1Password service account 的账户级额度（1000 次/天）被用光，Hermes、OpenViking 和官网部署都读不到密钥。审计发现大肥鱼用量面板有空转风险。
- 原因：`src/host/usage/secrets.ts` 只缓存读成功的值。读取失败时不记任何状态，密钥被服务端判失效（401/403）后会 `forget()`，两种情况下次取用都会马上重读；后台预热每 3 分钟一次，面板开着时 DeepSeek 每 30 秒、Claude 每 1 分钟重试，每次读取约 2 次请求，最坏一天上千次。
- 改动：两次真正读取 1Password 之间至少间隔 30 分钟（`SECRET_READ_COOLDOWN_MS`）。第一次总会读；冷却期内取用不启动读取器，直接报「暂时无法从 1Password 读取…，约 N 分钟后自动重试」；若是服务端判密钥失效后丢弃的，提示保持「…已失效，更新 1Password 后约 N 分钟内自动重读」，不把失效提示盖成临时故障。同时到来的多个取用共用一次读取；丢弃之后进行中的旧读取不写回缓存。冷却按单调时钟计。
- 不变：读成功后照旧只放内存、不写盘；配置与面板显示不变。

## 2026-11-14 Hermes 提醒气泡改成 Claude 同款（0.4.3-dfh.23）

- 现象：Hermes 等你决定、等你批准、定时任务失败的气泡永远是同一句固定文案（“Hermes 需要你确认 / 有一项请求等待处理，请查看对话。”），看不出是哪个对话、要决定什么、哪个任务为什么失败。
- 原因：最初按“只输出固定安全文案”设计，采集脚本 `scripts/hermes-notification-snapshot.py` 只导出 id，`src/host/hermes-policy.ts` 把标题和正文写死成两个枚举值。
- 改动：采集脚本多导出会话标题、等待处理的内容（提问原文；审批说明和命令）、定时任务名和失败原因，全部先强制过 Hermes 自带的脱敏函数（用不了就不带文字），单条 600 字、整份 12 万字封顶。配置被拦、投递失败的同一次运行原来会弹两条，现在只弹一条。标题改为 `Hermes 中“对话名”的这个任务需要你决定 / 批准 / 处理` 和 `Hermes 定时任务失败 · 任务名`，正文是原文；读不到时退回原文案。升级前留下的旧提醒在下一轮采集时补成原文，id、确认记录和“查看对话”链接不变。详见 HERMES.md「权限与行为」。
- 不变：提醒 id、确认记录、出现和消失规则；任务提示词、提问选项、工具返回和票据仍不导出。
- 回滚注意：旧版读不了新格式的 pending 条目，见 HERMES.md「回滚」。

## 2026-11-14 修复自主漫游及 Windows 屏外落位（0.4.3-dfh.22）

- 自主漫游检查整条水平路径，不再只检查终点；拒绝穿过多屏之间的空洞，保留无缝相邻屏幕间的走动。
- Windows/macOS 即使允许透明窗口伸出屏幕，也会按身体命中区兜底，至少保留 24px 可交互区域；不再把操作系统“不钳窗口”等同于“身体允许完全出屏”。
- 回归覆盖无鼠标输入的连续自主漫游、四边越界、多屏空洞、正常跨屏和小尺寸身体。此次消失的完整过程没有日志，不能据此断言唯一触发路径。

## 2026-11-10 补回 dfh.20 丢失的两项改动，部署加守卫（0.4.3-dfh.21）

- 现象：用量面板的 OpenRouter 额度、虎妞消息标题「虎妞说：」在 dfh.20 部署后消失。
- 根因：这两项在 2026-11-07 是用共享 checkout 里**未提交**的代码直接改安装包上线的，从没进过 `custom`。2026-11-08 另一个会话按规范从 `origin/custom` 构建 dfh.20 并整包镜像，于是把它们覆盖了。部署流程没有检查“线上那份是不是 `custom` 的子集”。
- 补回：OpenRouter 只读额度（`src/host/usage/openrouter.ts`，`usage.json` 的 `items.openrouter`），以及虎妞标题「虎妞说：」（保留 dfh.19 点「知道了」停朗读）。PR #26。
- 防护：新增 `dsh-pet/scripts/deploy-standalone.ps1` 作为唯一部署入口。工作区不干净、HEAD 不是 `origin/custom` 最新提交、安装包被手改过、线上构建不包含在本次提交里，任何一种情况都拒绝部署。部署时在安装目录写 `deploy-manifest.json`（提交、版本、asar 哈希）。见 INSTALL.md 与仓库根 AGENTS.md。
- 验证：npm test 1723 通过 1 跳过；typecheck、lint、prettier 通过。已部署，`/health` 返回 0.4.3-dfh.21，asar 哈希一致。用同一份代码实际读到 OpenRouter 账户余额与 Key 限额。

## 2026-11-08 修复桌面端 `S.isTypingTarget is not a function`（0.4.3-dfh.20）

- 现象：日志反复出现 `Uncaught TypeError: S.isTypingTarget is not a function (sprite/init.js:189)`，桌面端焦点进入按钮等元素时触发。
- 原因：`src/shared/hotkey.ts` 没有经 `src/shared/index.ts` 导出，桌面 `window.PetShared` 上缺这个函数。
- 改动：`index.ts` 补 `export * from './hotkey.ts'`；新增 `src/shared/index-exports.test.ts`，扫描桌面运行时所有 `S.名字`，确认共享层都有导出（修复前该测试只报出 isTypingTarget 一项）。

## 2026-11-08 点「知道了」停止这一条的语音（0.4.3-dfh.19）

- 需求：推送气泡朗读时，用户点「知道了」就停止这一条的语音播报。
- 改动：`src/shared/voice.ts` 的 `speakAlert(text, key)` 按提醒 id 记录在途朗读，新增 `stopAlertSpeech(key)`：还在合成就中止请求且不再播放，已在播放就立即暂停并释放音频；状态归 `idle`（不显示失败）。`src/shared/hermes-alert-panel.ts` 点「知道了」时先调 `stopAlertSpeech(id)`，不等确认请求返回。`runtime/electron-helper/sprite/bubble.js` 朗读时传入 `alert.id`。其它提醒、碎碎念和手动点播不受影响。
- 验证：npm test 1714 通过 1 跳过；test:ui 62 通过 1 跳过；typecheck、lint、check:runtime、format:check 通过；新增 voice 测试覆盖「播放中停止只停这一条」和「合成中停止不出声」。

## 2026-11-07 DSH 提醒“查看对话”打开 DSH（0.4.3-dfh.18）

- 背景：Hermes 退役计划阶段 4 第 5 项，蓝色大肥鱼“查看对话”从 `hermes://open` 改为打开 DSH。
- 调研：DSH 0.2.2 只注册 `dsh://open`（聚焦/拉起主窗口）；Windows 上任何 `dsh://…` 都走 single-instance 只聚焦，不解析会话参数；Web UI 也没有按会话的 URL 路由。所以无法直达某个会话。
- 改动：`source=dsh` 的提醒（`dsh`/`dsh-fail`）“查看对话”固定打开 `dsh://open`；气泡标题已带会话名。外链白名单 `safeHermesUrl` 只多放行精确的 `dsh://open`（`dsh://open/x`、带参数、大小写变体都拒绝）。Hermes 自己的提醒在 Hermes 停用前仍用 `hermes://open/<id>`；Claude/Windows 提醒仍无链接。
- 验证：npm test 1711 通过 1 跳过、typecheck、UI 测试 8/8；build + dist 通过。已部署到 `D:\App\dsh-pet`（停计划任务→镜像→启动，ASAR 哈希一致，部署前程序与状态备份在 `D:\Documents\AI_project\Hermes\retirement\phase4-backups\dsh-pet-dfh17-*`）。2026-11-07 写入一条 source=dsh 测试提醒，虎哥点“查看对话”确认 DSH 主窗口弹到前台。

## 2026-11-06 DSH v1 inbox 接收端（已部署）

- 基线：接收端初稿来自 custom / 2d0788c81cbdb68c1cfb6d8779835b9c6448345c（dfh.13）；主会话发现安装版已为 dfh.17，因此切到 origin/custom / 34add86 建立 feat/dsh-inbox-notifications 分支并迁移改动，保留当前“老大”称呼及新版 Claude 功能。生产者另在父仓维护。
- 目的：现有独立宠物接收 source=dsh 的 decision / task-failed / resolved，复用已有 v1 收件协议与本地确认。
- 影响：`dsh-pet/src/host/pet-inbox.ts` 扩展输入来源；`dsh-pet/src/host/hermes-policy.ts` 扩展持久化类别、ID 校验与排序；`dsh-pet/src/host/hermes-alerts.ts` 增加 DSH 显示来源并按来源隔离 resolved；`dsh-pet/src/shared/hermes-alert-panel.ts` 识别 DSH 标题并保留“老大”。对应 host 与 panel 测试同步。
- 去重沿用现有规则：同类别 source+key 在 pending 内幂等，重启后仍有效。外部确认不占永久 dismissed，确认或 resolved 后的重投仍由生产者负责抑制。
- resolved 只清除同来源、同 session、at 不晚于 resolved 的 decision，不影响失败、其他会话或其他来源。“知道了”仍只写本地状态，不批准或回复 DSH，不提供未授权深链。
- 验证：通过 outside-runner 执行 pet-inbox、hermes-alerts、hermes-policy、hermes-alert-panel 四个测试文件，27/27 通过；npm run typecheck 通过；git diff --check 通过。首次新增测试错误地把状态文件与 inbox 混放导致计数失败，已改为独立 inbox 子目录后重跑通过。迁移至 dfh.17 后主会话再次运行相同四项测试（27/27）、typecheck、diff --check，全部通过；npm run build 与 npm run dist 均通过，使用现有本机 Electron，无下载。已通过既有计划任务停止/启动完成部署，进程归零后备份替换；ASAR 哈希核对与 /health 通过，DSH 实际问答气泡获用户确认。
- 现有独立版发布方式见 INSTALL.md：包内 npm run build、npm run dist，产物 dist-app/win-unpacked。文档安装位置 D:\App\dsh-pet，计划任务 DSH Pet Standalone，GUI exe 隐藏启动；升级前停该宠物任务、替换安装目录、再启动。本轮已按此方式核验并部署，未重启 DSH。
- 迁移：无需改变 v1 格式或现有配置，旧状态仍可读。回滚前必须备份本地 hermes-alerts-state.json；旧版本无法解析新增 dsh/dsh-fail pending。回滚程序时同时恢复部署前精确状态备份，不能直接让旧版读新增类别，也不能覆盖 Hermes/Claude 配置。

- Claude 标题：读取当前 session 最新 custom-title，三种 decision 使用“Claude 中‘名称’的这个任务需要你决定/回复/批准”。15 项测试通过，备份更新全局 hook 完成；未宣称 Claude 生产 UI 验收。
