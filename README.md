# WebCodex

自托管 Codex Web GUI，支持密码登录、多账号切换和 CC Switch 风格的 API 渠道切换。

<img width="2559" height="1200" alt="QQ20260824-174258" src="https://github.com/user-attachments/assets/e2e92bfb-0124-4a5d-b52b-981bc16087b0" />

友情链接：[linuxdo](https://linux.do/)

## 功能

- 在浏览器中使用完整的 Codex Desktop 对话界面。
- 密码登录保护网页、管理 API、文件预览、上传和 IPC WebSocket。
- 多个 Codex/ChatGPT 账号加密保存与切换。
- 在连接管理“设置”页配置服务器级长期系统提示词，并自动应用到默认登录、账号和渠道运行态。
- OAuth 设备授权支持从远程浏览器登录，不依赖浏览器本机的 `localhost` 回调。
- 多个 Responses API、Chat Completions 或 Anthropic Messages 兼容渠道的 Base URL、模型、API Key、自定义请求头和查询参数切换。
- 渠道配置模板、检测、模型发现、复制、排序、备注和 JSON 导入/导出。
- 本地路由器提供按渠道重试、备用优先级、自动故障转移、可关闭的失败无限重试、熔断和最近请求统计。
- Chat Completions 与 Anthropic Messages 上游会自动转换 Responses 请求、响应、SSE、工具调用和 `previous_response_id` 上下文。
- 账号模式与渠道模式由后端强制互斥；启用其中一个会停用另一个，但不会删除另一套配置。
- 切换完成后热重启 Codex app-server，无需重启 Web 服务或重新登录 Web GUI。
- 各渠道始终使用独立的 `CODEX_SQLITE_HOME`；账号默认隔离，也可在面板“设置”中开启所有账号统一共享任务。
- 密钥使用 AES-256-GCM 加密，账号 token/API Key 不会返回浏览器，也不会进入 `localStorage`。

切换是服务器级全局操作。所有连接到同一个实例的浏览器共享当前账号或渠道。

## 环境要求

- Node.js 22.12 或更高版本。
- Git。
- 已安装原生 Codex CLI，或设置 `CODEX_CLI_PATH` 指向 Codex 可执行文件。服务会在启动监听前自动解析 PATH；Windows 需要 `codex.exe`，不能使用仅供 shell 调用的 `.cmd` shim。
- 首次安装需要下载约 540 MB 的 Codex Desktop 资源。

建议先确认 Codex CLI 可用：

```bash
codex --version
codex login status
```

若 PowerShell 能找到 CLI、服务仍提示路径错误，可显式固定原生二进制：

```powershell
$env:CODEX_CLI_PATH = (Get-Command codex.exe -CommandType Application).Source
```

若尚未登录：

```bash
codex login --device-auth
```

## 安装

从源码安装时，`npm install`/`npm ci` 会自动执行 `prepare`：下载固定版本的 Codex Desktop ZIP、校验 SHA-256、提取并打补丁，然后构建浏览器端与服务端。

```bash
cd /path/to/webcodex
npm install
```

本仓库的准备脚本可在 Windows、macOS 和 Linux 运行。若已有与当前版本及校验值完全匹配的 Codex Desktop ZIP，必须在安装前设置它，才能避免首次约 540 MB 的下载：

```bash
HOSTED_CODEX_APP_ZIP=/absolute/path/to/ChatGPT.zip npm install
```

PowerShell：

```powershell
$env:HOSTED_CODEX_APP_ZIP = "C:\downloads\ChatGPT.zip"
npm install
```

## 从源码启动

`CODEX_WEB_PASSWORD` 是必填项；未设置时服务会拒绝启动。

Linux/macOS：

```bash
export CODEX_WEB_PASSWORD='请换成高强度密码'
export CODEX_WEB_VAULT_KEY='独立且长期不变的密钥'
export CODEX_WEB_ALLOWED_ROOTS='/srv/repos:/home/me/projects'
npm run server -- --host 127.0.0.1 --port 8214
```

PowerShell：

```powershell
$env:CODEX_WEB_PASSWORD = "请换成高强度密码"
$env:CODEX_WEB_VAULT_KEY = "独立且长期不变的密钥"
$env:CODEX_WEB_ALLOWED_ROOTS = "C:\project;D:\repos"
npm run server -- --host 127.0.0.1 --port 8214
```

然后打开 <http://127.0.0.1:8214>。

`npm run server` 直接运行上一次编译产物。修改源码后需要先构建，或使用会先构建前后端的开发命令：

```bash
npm run dev:server -- --host 127.0.0.1 --port 8214
```

完成一次可信构建后，进程管理器也可直接运行编译产物：

```bash
node src/server/main.js --host 127.0.0.1 --port 8214
```

## 从 npm 包启动

发布后的 runtime tarball 不包含 TypeScript、补丁、准备脚本、Vite 配置或平台原生 Codex CLI。安装包用户需要先让原生 `codex` 位于 PATH，或设置 `CODEX_CLI_PATH`，然后调用 `webcodex` bin；不要在包目录中执行 `npm run server`：

```bash
CODEX_WEB_PASSWORD='请换成高强度密码' \
npx --yes webcodex@<固定版本> --host 127.0.0.1 --port 8214
```

或：

```bash
npm install --global webcodex@<固定版本>
CODEX_WEB_PASSWORD='请换成高强度密码' webcodex --host 127.0.0.1 --port 8214
```

在正式版本发布到 npm 前，上述命令不可用。

## 反向代理

如果需要监听非回环地址，请放在 HTTPS 反向代理、Tailscale 或 WireGuard 后面，并设置：

```bash
CODEX_WEB_SECURE_COOKIE=1
```

反向代理必须转发 WebSocket Upgrade 并保留浏览器看到的 `Host`。若希望登录限速按真实客户端 IP 而不是按代理统一计数，还需把 `CODEX_WEB_TRUST_PROXY` 设置为可信代理地址/CIDR（可用逗号分隔）；只有服务端口无法被客户端绕过代理直连时，才可设为 `1`。

不要直接把未加密的端口暴露到公网，也不要无条件信任来自公网的 `X-Forwarded-For`。

手机必须使用与桌面相同的 HTTPS 域名访问，不能在桌面使用 `https://codex.example.com`、手机改用 `http://服务器IP:8214`。启用 `CODEX_WEB_SECURE_COOKIE=1` 后，浏览器会拒绝通过 HTTP 设置登录 Cookie；仅限可信内网的 HTTP 调试可移除此变量并重启服务。若反向代理没有保留原始 `Host`（包括非标准端口），登录会显示“Cross-origin login rejected”。从聊天软件或社交应用的内置浏览器打开时，建议改为在系统 Safari/Chrome 中打开，并清除该站点的旧 Cookie 后再试。

## 手机版界面

手机布局会自动处理刘海/圆角安全区、浏览器动态地址栏、横竖屏与软键盘高度。侧栏在手机上默认关闭；“账号 / 渠道”入口默认收起在右上角，点击箭头展开后再点击可打开全屏管理面板。工作区选择器中的单击用于选择当前目录，右侧 `›` 用于进入子目录。

登录页、对话主壳、侧栏、右/底面板、账号/渠道管理面板和工作区选择器均包含 320px 小屏及横屏规则。输入控件保持至少 16px 字号，主要触控目标保持至少 44×44px，避免 iOS 自动缩放和误触。

## 多账号切换

登录 Web GUI 后，点击悬浮的“账号 / 渠道”：

1. 打开“多账号”。
2. 点击“OAuth 设备授权登录”，在当前浏览器打开 OpenAI 验证页并输入面板显示的一次性代码。服务器会在后台完成授权，不会跳转到浏览器本机的 `localhost`，也不需要开放或转发端口 `1455`。
3. 授权状态显示为完成后，点击“保存授权账号”。也可选择“导入服务器当前登录”，读取 `CODEX_WEB_BASE_CODEX_HOME` 下现有的 `auth.json`，或粘贴另一个受信任 Codex 登录生成的完整 `auth.json`。
4. 点击“启用账号”。服务会保存当前账号可能已轮换的新 token、投影目标账号并等待 app-server 重新初始化。

账号摘要接口只返回名称和可选邮箱，不返回 access token、refresh token、API Key 或原始 `auth.json`。

如需让所有账号看到同一任务列表，打开“设置”，勾选“所有账号统一共享任务”并保存。首次开启会把当前活动账号（没有活动账号时为列表中的第一个账号）的现有任务库作为共享任务库；其他账号原有的隔离任务不会自动合并。关闭后各账号恢复使用自己的任务库。此设置只共享账号任务与会话数据库，不共享 `auth.json`，也不会影响渠道模式。

远程服务器优先使用面板中的 OAuth 设备授权；它只需由服务器发起出站 HTTPS 请求。也可以在服务器本机执行官方 `codex login --device-auth` 后导入结果。不要通过聊天、工单或公开网络传递 `auth.json`。

## 长期系统提示词

在右下角“账号 / 渠道”中打开“设置”，可以编辑不设专用字符上限的长期系统提示词。保存后服务会重新生成当前运行态的 `config.toml` 并热重启 app-server；空内容表示停用。请求仍受 Web 服务统一的 2 MiB 请求体安全上限约束。

该文本通过 Codex 官方的 `developer_instructions` 配置作为额外 developer-role 指令注入，不会替换 Codex 内置安全、工具或协作模式指令。它是服务器级全局配置，对默认登录、全部账号和全部渠道生效。系统提示词以明文保存在受保护的 `profiles.json` 中并会返回给已登录的管理界面，因此不要放入密码、Token、API Key 或其他秘密。

## 渠道切换

“渠道切换”仍使用 Codex 官方的 Responses model provider。活动 Codex
app-server 连接只监听回环地址且带随机内部密钥的本地路由器，再由路由器
调用选定的上游：

```toml
model = "your-model"
model_provider = "codex_web_channel"

[model_providers.codex_web_channel]
name = "Your Gateway"
base_url = "http://127.0.0.1:<random-port>/v1"
wire_api = "responses"
env_key = "CODEX_WEB_CHANNEL_API_KEY"
request_max_retries = 0
stream_max_retries = 0
```

`CODEX_WEB_CHANNEL_API_KEY` 在该运行态中是本地路由器的随机内部密钥，
不是上游 API Key。上游密钥只由 Web 服务从加密 vault 中按请求解密，
不会交给 app-server 或浏览器。

直连 Anthropic 时，在面板中选择“Anthropic Messages”模板，填写
`https://api.anthropic.com/v1`、Claude 模型 ID 和 API Key。路由器会调用
`POST /v1/messages`，将密钥放入 `x-api-key`，并在未自定义时发送
`anthropic-version: 2023-06-01`；模型发现使用 `GET /v1/models`。如果兼容
网关要求 `Authorization: Bearer ...`，应把 API Key 字段留空，并在自定义
请求头中显式配置 `Authorization`。协议字段与流式事件转换依据
[Anthropic Messages API](https://platform.claude.com/docs/en/api/messages)
和[流式响应文档](https://platform.claude.com/docs/en/build-with-claude/streaming)。

渠道 Base URL 必须使用 HTTPS；只有 `localhost`、`127.0.0.0/8` 和
`::1` 回环地址允许 HTTP。URL 中禁止用户名、密码、query 和 fragment，
查询参数应填写在单独的加密字段中。路由器默认还拒绝解析到私网地址的远程
主机；确实需要访问受信任内网网关时设置
`CODEX_WEB_ALLOW_PRIVATE_CHANNELS=1`。升级前保存的非安全活动渠道会被
自动停用，但记录会保留，修改后可重新启用。

面板中的失败重试次数在当前渠道内生效；重试耗尽后，只会切换到已启用且
设置了备用优先级的渠道。网络错误、HTTP 408、429 和 5xx 可以触发切换；
其他 4xx 会直接返回，避免把无效请求扩散到所有渠道。连续三次可重试失败
会熔断 30 秒。备用渠道使用自己的模型配置。

连接管理“设置”页的“渠道失败自动无限重试”默认开启。当本轮全部候选渠道
都因网络错误、HTTP 408、429 或 5xx 失败时，路由器会使用最长 10 秒的指数
退避继续尝试，不把临时 502 返回给对话。请求成功、用户在对话中手动停止、
客户端断开，或关闭该设置后结束。401、403、安全校验和配置错误不会无限
重试。少数网关可能已经处理请求后才返回 5xx，因此开启此功能存在重复执行
请求或工具调用的风险。

“导出渠道”生成的 JSON 包含明文 API Key、自定义请求头和查询参数，便于
迁移，但不再受 vault 加密保护。只应保存到可信位置，用完后及时删除。

## 配置

启动时会先验证 `better-sqlite3` 原生模块。若发现从其他平台复制
`node_modules` 导致的 `invalid ELF header`、错误架构或 Node ABI
不兼容，服务只会强制重装并重建该依赖，然后继续启动。设置
`CODEX_WEB_AUTO_REPAIR_NATIVE=0` 可禁用此自愈；每个进程最多尝试一次，
修复失败时会保留 npm 的具体错误。

| 环境变量                           | 默认值                        | 说明                                                                    |
| ---------------------------------- | ----------------------------- | ----------------------------------------------------------------------- |
| `CODEX_WEB_PASSWORD`               | 无                            | 必填的 Web GUI 登录密码。                                               |
| `CODEX_WEB_VAULT_KEY`              | Web 密码                      | 用于派生账号/渠道加密密钥。生产环境应单独设置并长期保持不变。           |
| `CODEX_WEB_DATA_DIR`               | `~/.codex-web`                | 加密 profile、会话签名/撤销状态和受管运行目录。                         |
| `CODEX_WEB_BASE_CODEX_HOME`        | 原 `CODEX_HOME` 或 `~/.codex` | 首次快照默认登录、每次读取基础 `config.toml` 及共享配置的来源。         |
| `CODEX_WEB_ALLOWED_ROOTS`          | 启动目录                      | 浏览器 `/@fs` 的用户配置根。Windows 用 `;` 分隔，Unix 用 `:` 分隔。     |
| `CODEX_WEB_LOCALE`                 | `zh-CN`                       | 上游 Codex 界面语言（BCP 47 标签）；例如设为 `en-US` 可切换为英文。     |
| `CODEX_WEB_SECURE_COOKIE`          | `0`                           | 使用 HTTPS 时设为 `1`，给登录 Cookie 添加 `Secure`。                    |
| `CODEX_WEB_TRUST_PROXY`            | 不信任代理头                  | 可信反向代理地址/CIDR；`1` 表示信任全部代理，只能在禁止绕过代理时使用。 |
| `CODEX_WEB_ROUTER_PORT`            | 随机回环端口                  | 本地渠道路由器端口；通常无需固定。                                      |
| `CODEX_WEB_ALLOW_PRIVATE_CHANNELS` | `0`                           | 设为 `1` 后允许渠道域名解析到私网地址；只用于受信任网关。               |
| `CODEX_CLI_PATH`                   | PATH 中的 `codex`             | 指定 Codex CLI 可执行文件。                                             |

如果未单独设置 `CODEX_WEB_VAULT_KEY`，修改 `CODEX_WEB_PASSWORD` 后旧的加密账号和渠道将无法解密。设置独立 vault key 后可以安全地轮换 Web 登录密码。

默认 `auth.json` 只在第一次建立默认运行态时快照。若首次启动时基础 Codex home 尚未登录，之后在那里执行 `codex login` 不会自动替换已有快照；请用“导入服务器当前登录”创建账号，或在全新数据目录中重新初始化。

`CODEX_WEB_ALLOWED_ROOTS` 只限制浏览器文件预览入口，并不改变 Codex agent 本身的沙箱和宿主权限。受管 worktree 与当前进程的上传目录会动态加入浏览器可访问范围；基础 Codex home、基础 SQLite home 和 Web 数据目录即使位于允许根下，仍会被显式保护。能访问 Web GUI 的用户仍可能通过 Codex 执行命令或读取 agent 获准访问的文件。

## 数据隔离

默认数据布局：

```text
~/.codex-web/
├── profiles.json              # 账号/渠道元数据、全局设置和 AES-GCM 密文
├── password.salt
├── vault.salt
├── session.key
├── revoked-sessions.json      # 未过期的注销会话
├── channel-stats.json         # 最多 500 条渠道请求摘要，不含密钥和正文
├── instance.lock
└── runtime/
    ├── default-codex-home/    # 未启用切换功能时的默认投影
    ├── profiles/
    │   ├── account/<id>/      # 每账号独立 CODEX_HOME
    │   └── channel/<id>/      # 每渠道独立 CODEX_HOME
    └── state/
        ├── account/<id>/      # 默认每账号独立；共享开启时所有账号指向其中一个
        └── channel/<id>/      # 每渠道 SQLite 状态
```

活动运行态必须按 Codex 的要求包含明文 `auth.json` 或进程环境中的渠道密钥，因此运行该服务的 OS 用户必须受信任。app-server 成功切换后会删除非活动运行目录中的 `auth.json`，启动时也会清理上次异常退出可能留下的非活动投影；非活动 profile 的持久秘密只保存在加密 vault 中，不生成明文 `.bak`。

账号/渠道的凭据记录始终分别加密保存。SQLite 状态和任务文件默认隔离；开启账号任务共享后，活动账号会投影到一个公共账号运行目录和 SQLite 状态目录，再写入该账号自己的凭据，渠道仍独立。`skills`、`plugins`、`rules` 链接到基础 Codex home，`AGENTS.md`、`AGENTS.override.md` 与 `requirements.toml` 也会复制共享。一个数据目录只能由一个服务进程使用，不支持共享数据目录的多副本部署。

## 安全边界

WebCodex 本质上可以操作运行服务的用户账号。请至少做到：

- 使用高强度密码和 HTTPS。
- 仅允许可信用户访问。
- 使用权限受限的独立 OS 用户运行。
- 用 `CODEX_WEB_ALLOWED_ROOTS` 限定浏览器可预览目录。
- 不把 `~/.codex-web`、`auth.json` 或 `.env` 提交到 Git。
- 定期轮换 Web 密码、渠道 API Key，并撤销不再使用的账号 token。

登录实现包括 HttpOnly/SameSite Cookie、CSRF token、同源校验、登录限速、WebSocket Cookie/Origin 校验和会话过期断开。`/@fs` 会在打开前后复核规范路径与文件身份，只从已验证的同一文件句柄响应，并拒绝硬链接；主动内容响应使用 sandbox CSP，HTML/JS/SVG/XML 强制下载。

上传接口采用 CSRF/Origin 校验、流式落盘、单文件 100 MiB、单请求 20 个文件和单进程 1 GiB 的容量上限；临时目录会在服务正常关闭时删除。强制终止或系统崩溃可能留下 OS 临时文件，需按主机策略定期清理。

## 已知限制

- 账号/渠道选择是服务实例级全局状态，不是浏览器或用户级状态。
- 渠道支持 Responses、OpenAI Chat Completions 和 Anthropic Messages；不直接支持 Amazon Bedrock、Vertex AI 等平台专用协议。
- Chat Completions 与 Anthropic Messages 的 `previous_response_id` 转换历史只保存在当前进程内，最多 100 条、闲置一小时；服务重启后不能续接该转换历史。
- Anthropic 转换覆盖文本、图片、客户端工具调用、普通用量与流式增量；Anthropic 专有的 extended thinking、citations、server tools 和 prompt caching 控制块不会映射为 Responses 字段。
- 故障转移只发生在上游开始向客户端返回响应之前；流式响应已经开始后不会自动重放到备用渠道，以免重复工具调用或输出。
- 失败无限重试也只发生在上游尚未开始返回成功响应之前；上游若在处理请求后才返回 5xx，重新提交可能造成重复副作用。
- 账号/渠道热切换只支持本地 stdio app-server；外置长驻 app-server 不会继承新环境。
- 当前所有路由都是站点根绝对路径，不支持部署到 `/codex/` 等 URL 子路径。
- 准备流程固定使用 Darwin ARM64 Codex Desktop 资源。Web 对话、文件及账号/渠道流程可跨平台运行，但内嵌 `node-pty` 等原生模块不是 Windows/Linux 版本；集成终端和其他 Electron 原生功能未承诺可用。
- Codex Desktop 资源与 Codex CLI 协议存在版本耦合，升级任一方后都应重新跑完整回归。
- 纯 Node 在 Windows 上无法从已打开句柄原子取得最终路径；`/@fs` 的前后规范路径、`dev`/`ino` 与硬链接检查已消除静态服务器重新打开文件的主要竞态，但不宣称能抵御同一 OS 用户持续高速替换 junction 的形式化零竞态攻击。因此 Web GUI 用户和运行服务的 OS 用户仍必须属于同一高信任边界。
- Windows 未启用长路径支持时，Codex CLI 的大型插件同步可能报告 `Filename too long`；这不影响 Web 服务启动，但相关插件可能不可用。
- 项目不内置 TLS、URL 前缀适配、systemd/容器编排或多用户权限模型。

## 外置 app-server

上游 `codex_remote_proxy` 连接长驻 app-server 的方式不适用于账号/渠道热切换，因为外置进程不会继承本服务更新后的 `CODEX_HOME` 和渠道环境变量。需要切换功能时，请使用默认的本地 stdio app-server 模式。

## 开发与验证

```bash
npm test
npm run build
npm audit --omit=dev
```

已启动 WebCodex 和带远程调试端口的 Chrome/Edge 后，可执行移动端几何回归：

```bash
WEB_CODEX_URL=http://127.0.0.1:8214 \
CDP_URL=http://127.0.0.1:9222 \
WEB_CODEX_PASSWORD='测试登录密码' \
npm run test:mobile
```

该测试覆盖 320×568、390×844 和 844×390，使用真实触摸事件检查登录页、动态主壳、初始侧栏状态、账号/渠道面板、横向溢出及 44px 触控目标。脚本默认等待 CDP 端口就绪 30 秒，可通过 `CDP_STARTUP_TIMEOUT_MS` 调整。

`npm run build` 在没有设置 ZIP 时复用已有的 `scratch/asar`，然后构建浏览器端与服务端。完整重新下载/校验（或使用 `HOSTED_CODEX_APP_ZIP`）、提取、打补丁并构建：

```bash
npm run prepare
```

清理完整应用解包副本、E2E 数据、测试 ASAR 和日志，同时保留当前可运行的 `scratch/asar`：

```bash
npm run clean
```

可先使用 `npm run clean -- --dry-run` 查看将删除的内容。重新执行 `npm run prepare` 时，提取 `app.asar` 后也会自动删除体积较大的 `scratch/ChatGPT.app` 中间目录。

准备流程会逐文件运行 Prettier，避免多个大型上游 JS 文件的 AST 同时占用内存；`26.721.30844` 的主 bundle 在格式化时会超过 1 GB，因此格式化子进程的默认 V8 堆上限为 4096 MB（这是上限，并不会预先占满）。确有需要时可通过 `CODEX_WEB_PRETTIER_HEAP_MB` 设置为 512–8192 之间的整数。内存不足且没有 swap 的主机不适合直接执行完整准备流程，应在资源更充足的机器构建后上传 npm tarball。

发布内容只读检查：

```bash
npm pack --dry-run --json --ignore-scripts
```

`--ignore-scripts` 用于只检查当前构建产物；正式 `npm publish` 会运行 `prepare`，应在干净、隔离的发布环境再验证一次完整生命周期。

公开发布前还必须确认 Codex Desktop 提取资产的再分发授权。项目自身的 MIT 许可证不自动授予上游专有资产的分发权；若无明确授权，不应公开发布包含 `scratch/asar` 的自包含 tarball。

## 第三方与许可证

- Electron-to-browser 桥接与补丁工作流采用 MIT 许可；版权与许可文本保留在 `LICENSE`。
- 渠道行为参考：[farion1231/cc-switch](https://github.com/farion1231/cc-switch)，MIT。
- 多账号需求调研参考：[jlcodes99/cockpit-tools](https://github.com/jlcodes99/cockpit-tools)，CC BY-NC-SA 4.0。
- Codex provider、认证和状态目录格式依据 [OpenAI Codex 配置文档](https://developers.openai.com/codex/config-advanced/) 与 [认证文档](https://developers.openai.com/codex/auth/)。

账号和渠道模块为 clean-room TypeScript 实现，没有复制 cockpit-tools 的受限许可源码。本项目自有源码采用 MIT 许可；详见 `THIRD_PARTY_NOTICES.md`。
