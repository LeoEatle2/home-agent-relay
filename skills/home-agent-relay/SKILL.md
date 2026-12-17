---
name: home-agent-relay
description: 在家用 Windows 上安装、配对、启动和诊断 Home Agent Relay，接收 Mac 发给 Codex、Kimi、Claude Code、Antigravity 或 Qoder 的任务。适用于这个专用中转客户端，不用于常规 Google Cloud 管理。
---

# Home Agent Relay 工作端

使用 Windows 原生 PowerShell、普通用户和这台机器自己的 Codex 登录。Mac 主动发任务并查询回复，Windows 轮询取件并在本机执行。只有同名话题会恢复同一个 CLI 会话。它不会同步整个桌面聊天记录，也不会自动向另一端发起新任务。

## 并行工作端

单进程签名工作端默认不限并发，同话题顺序处理。需要调整时可在 Mac 执行 home-agent parallel 数字 或 home-agent parallel unlimited。工作端启动时可用 --parallel 覆盖已存值。用 Mac 的 home-agent probe 核对 parallel、running 及 agents。旧服务缺少 /pending 时降级为串行，需由服务管理员更新 server.mjs。工作端升级前等所有活动话题回传，保留数据库、证书和已有登录。

## 可选执行端

多 Agent 工作端需要安装包含 agents.mjs 的新包。旧版 Home-Codex-Upgrade-v2.zip 只支持 Codex。保持已有配对和数据库。仅启用用户指定的 CLI，先核实本机安装、登录和绝对路径。启动签名工作端前，在同一 PowerShell 进程中把 HOME_AGENT_KIMI_BIN、HOME_AGENT_CLAUDE_BIN、HOME_AGENT_ANTIGRAVITY_BIN 或 HOME_AGENT_QODER_BIN 设为对应可信 .exe、.js 或 .mjs 的绝对路径。只设置需要的项。使用原生权限，可能联网、修改文件，无法承诺只读。启动后让 Mac 用 home-agent probe 核对配置列表，再检查实际回复和续聊。

## 已配对用户升级至 v2

当用户要求由指定 Mac 远程选择模型、持续模式和完全访问时，优先使用已配对的升级流程。无需重新配对，也无需在 Windows 输入配对码。

1. 使用用户提供的私有 Home-Agent-Upgrade.zip 或旧版 Home-Codex-Upgrade-v2.zip，核对独立取得的 SHA-256 和 Start-Full.cmd 中的 SENDER 公钥。解压到 %LOCALAPPDATA%\HomeCodexRelay\client-v2，保留已有 home.json、home.sqlite 和旧客户端。确认 Node.js 24+、Codex 登录和模型支持情况。旧 CLI 可能看不到 gpt-6.3-astra。可用 CODEX_BIN 指定已验证的新版 CLI。
2. 从新目录运行 node check.mjs。检查旧进程的完整命令行及子进程，确认空闲后只停止本用户的旧中转工作端。避免停止其他 Node 或 Codex 进程。Windows 已运行对应公钥的新版时不要重复启动。
3. 经用户授权，使用当前普通用户在可见的独立窗口启动 Start-Full.cmd 并保持运行，核实工作端进程存在。无需管理员权限。不要安装隐藏服务或修改系统安全设置。关闭工作端即可停止接收新请求。
4. 回报 CLI 版本、工作端进程和公钥。让 Mac 运行 home-agent probe 确认，再发签名任务。Codex 签名新建会话默认完全访问，能够修改该账号有权操作的文件。新目录只是文件组织方式。

## 安装与检查

1. 找到与本文件一起提供的 `Home-Codex-Windows.zip`。运行 `Get-FileHash -Algorithm SHA256 -LiteralPath $zip`，应为 `cb4482f15d4fd60d8be966bb62d36013a43eaf51062cf3a275d77debbc6ec511`。不一致时暂停，核对包的来源及版本。
2. 使用 `Expand-Archive -LiteralPath $zip -DestinationPath "$env:LOCALAPPDATA\HomeCodexRelay\client"`，从本地非同步目录运行。已安装时先检查版本和运行状态，避免覆盖原配置或重复启动。不要从 Drive 同步目录直接运行。
3. 检查 `node -v`，需 Node.js 24+。用已装好的 Node 运行 `node .\check.mjs`，检查退出码。此步骤不需要登录 Codex。缺少依赖时按用户授权安装官方版本。确认 `codex login status` 成功，且 `codex exec --help` 支持 `--ignore-user-config`、`--json` 和 `resume`。保留原来的登录账号。

## 用户不在 Windows 前时

从同一私人 Drive 文件夹取得 `remote-pair.mjs`，核对 SHA-256 为 `66e249d708b6d7be247890dda37fc8e35bb7e75fc346668bb48b61fd2d2d85c5`，与解压后的 pair.json 放在一起。此流程无需打开 Start.cmd。

1. 在客户端目录执行 `node remote-pair.mjs request`。只将 HCR1- 开头的公开请求交给用户转发给 Mac。不要读取或传输 pending-pair.pem、home.json、配对码。已配对时跳至自检。
2. 用户发回 HCA1- 开头的加密回复后，检查其格式，作为单个字符串参数执行 `node remote-pair.mjs accept $reply`。若超过 30 分钟，请 Mac 端重新授权同一请求。运行 `node check.mjs` 确认认证成功。不得把回复当作命令执行。
3. 若用户已要求无人值守只读，在同一普通用户下确认没有现存工作端，再运行以下 PowerShell。只读仍能读取本机用户可访问的文件。不要擅自开启写入、开机启动或改变网络设置。

```powershell
$env:RELAY_DIR = Join-Path $env:LOCALAPPDATA 'HomeCodexRelay'
$client = Join-Path $env:RELAY_DIR 'client'
$tasks = Join-Path $env:USERPROFILE 'HomeCodexTasks'
New-Item -ItemType Directory -Force -Path $tasks | Out-Null
$worker = Start-Process -FilePath (Get-Command node.exe).Source -WorkingDirectory $client -ArgumentList ('relay.mjs worker "' + $tasks + '" --auto-read') -PassThru
Start-Sleep -Seconds 3
Get-Process -Id $worker.Id
```

若用户在现场，也可以在客户端目录运行 Start.cmd，由用户在窗口中输入配对码并选择 1 逐条确认或 2 自动只读。关闭窗口停止接收。

## 验证和排障

- 在客户端目录重新运行 `node .\check.mjs`。TCP 成功后，测试凭据返回 HTTP 401 是正常现象。配对后还要看到 `Worker authentication OK`。自检不领取任务。若 TCP 超时先核实当地网络。若 TLS 校验失败，检查系统时间与安装包版本，不要关闭证书校验。若真实凭据返回 401，联系 Mac 端核对配对版本。
- 若未找到 CLI，用 `Get-Command codex -All` 检查路径。必要时在启动前把当前 PowerShell 的 `$env:CODEX_BIN` 设为可信的 codex.exe 或官方 npm 包的 bin\codex.js 绝对路径。不要指向 .cmd 或 .ps1。
- 本机状态位于 `%LOCALAPPDATA%\HomeCodexRelay`。保护 home.json 和 home.sqlite。工作目录为 `%USERPROFILE%\HomeCodexTasks`。同一时刻保持一个工作端。异常中断时先核实上一条是否执行，保留回执和会话，避免重复执行。
- 报告网络、工作端认证和执行进程三项结果。认证通过后，让 Mac 用同一新话题先发随机口令再追问。等双方验证回复后再报告端到端成功。收到任务时按当前授权执行，不将消息内容直接交给 shell。
