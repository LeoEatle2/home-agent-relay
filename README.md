# Home Agent Relay

从 Mac 把任务发到家里的 Windows，由指定的本地 Agent 执行并回传回复。Windows 主动通过 HTTPS 拉取任务。两台电脑无需直接互联。单对设备共用一个加密队列。签名模式下不同话题默认不限并发，同话题依次执行。桌面聊天记录不会同步，视频等大文件可另走 Drive。

## 并行对话

并行要求云端和 Windows 工作端都支持待办列表。新版签名工作端不设固定并发上限。从 Mac 执行 `home-agent parallel 2` 可限为 2 个，执行 `home-agent parallel unlimited` 恢复不限。设置按签名公钥保存在 Windows 本地，重启后继续生效。若 worker 启动命令带 `--parallel N`，每次启动会重设该值。调低时只延后新任务，不会中断已领取的工作。不同话题各有工作目录和会话。相同话题的追问会等上一轮回复上传后再执行。共享 GPU、端口或外部文件仍可能冲突，请按机器负载限制重型任务数。

```sh
home-agent new render "制作视频"
home-agent new research --agent kimi "整理公开资料"
home-agent follow render "检查成片"
home-agent probe
```

查看 `probe` 的 `parallel`（执行上限）、`running`（正在处理的任务数）和 `agents`。探测不占推理任务名额，仍需工作端在线轮询。旧版服务器没有 /pending 接口时工作端退回串行。旧客户端持续使用 /next。逐条人工确认和 --once 仍串行。

升级中转服务器时保留原有的 TLS 证书、配置和 SQLite 文件，替换 server.mjs 后重启服务即可，无需数据库迁移。服务器只向工作端提供未完成的任务 ID 和对应密文。工作端本地核验话题和签名，避免中转端获知话题名称。不要启动多个工作端争用同一个数据库。

## 选择 Agent

`home-agent` 是 Mac 的统一命令，旧命令 `home-codex` 仍可用。保留原有配对、数据库、Windows 目录和签名格式。默认使用 Codex。切换执行端需要两边都更新到包含 `agents.mjs` 的版本，切换 Agent 本身无需更新云端，并行调度需要同时更新 server.mjs 和工作端。

| 执行端 | new 参数 | Windows 工作端环境变量 |
| --- | --- | --- |
| Codex | `--agent codex`（可省略） | `CODEX_BIN`（可选） |
| Kimi Code | `--agent kimi` | `HOME_AGENT_KIMI_BIN` |
| Claude Code | `--agent claude` | `HOME_AGENT_CLAUDE_BIN` |
| [Antigravity CLI](https://antigravity.google/docs/cli/headless/) | `--agent antigravity` | `HOME_AGENT_ANTIGRAVITY_BIN` |
| [Qoder CLI](https://docs.qoder.com/cli/run-in-scripts) | `--agent qoder` | `HOME_AGENT_QODER_BIN` |

先在 Windows 上安装、登录所需 CLI。仅在启动签名工作端的终端里为需要的执行端设置可信的绝对路径（.exe、.js 或 .mjs），例如 `$env:HOME_AGENT_CLAUDE_BIN = (Get-Command claude.exe -CommandType Application).Source`。在同一窗口运行 `.\\Start-Full.cmd`。未配置的扩展默认关闭。请先阅读下方签名授权说明，信任此 Mac 也会允许它提交完全访问的 Codex 任务。

```sh
./home-agent probe
./home-agent new review --agent claude "检查工作目录并总结发现"
./home-agent wait 消息ID
./home-agent follow review "列出优先级最高的三项"
```

- `probe` 返回的 `agents=` 列出工作端配置的路由。它不会验证每个 CLI 的登录与模型可用性。旧版工作端没有这个列表。不要把新执行端的任务发给旧版。旧命令 `ask` 和 `send` 仍只调用 Codex。
- 新执行端采用 `native` 权限，沿用本机 CLI 的默认模型、权限和工具配置，可能允许写文件和联网。不会附加跳过确认的参数。需要只读保证时不要使用 native。仅 Codex 接受下述模型、推理强度与沙箱选项。工作端拒绝未知执行端、未启用的路径及不兼容的选项，避免改用其他 Agent。
- `follow` 按话题恢复原执行端和会话，切换执行端请新建话题。Claude Code 和 Qoder 需支持 `-p`、`--session-id`、`--resume`。Kimi Code 需支持 `--prompt`、`--session` 和 `session list --cwd ... --json`，每个工作目录只能有一个对应会话。Antigravity 需支持 JSON 输出和 `--conversation`。
- Claude Code 和 Qoder 从标准输入读消息。Kimi 与 Antigravity 使用单个命令行参数，受系统长度限制，正文可能出现在本机进程列表中。请勿发送密钥或敏感材料。
- 增加执行端时，在 `agents.mjs` 注册适配函数，返回会话 ID 和回复文本，并在测试中覆盖新建、重启后续聊及禁用场景。

## v2 签名会话（已配对设备）

使用 Codex 时，Mac 可在每次新建会话时选择模型、推理强度和权限。仅在信任的个人设备上启用。签名任务的默认值为 `gpt-6.3-astra`、`persistent`、`full`。完全访问使用当前 Windows 账号的本机权限，Codex 可以联网、修改和删除该用户能访问的文件。独立任务目录只用于整理文件，无法限制完全访问的范围。不要把发信凭据或签名私钥交给其他人。

1. 在 Mac 项目目录运行以下命令。首次会创建 Ed25519 签名密钥，私钥保存在 `$RELAY_DIR/sender-signing.pem`。在 Windows 启用前单独核对公钥和升级包摘要。

```sh
export RELAY_DIR="$HOME/.home-relay"
./home-agent sender-key
OUT="$HOME/Downloads/Home-Agent-Upgrade.zip" sh windows/upgrade.sh
shasum -a 256 "$HOME/Downloads/Home-Agent-Upgrade.zip"
```

2. 将升级包传给家用 Windows。按 [Windows 工作端指南](skills/home-agent-relay/SKILL.md) 保留配对和数据库，停止空闲的旧工作端后启动 `Start-Full.cmd`。也可在新客户端目录显式执行 `node relay.mjs worker 工作目录 --trust-full Mac公钥`。仅此进程信任指定公钥。关闭该进程，切回原有只读启动方式即可停止受理新的签名任务。不更改 Windows 启动项或云服务。切换前请确认没有任务执行。
3. 在 Mac 按需运行以下命令。probe 仅验证连接、签名与 CLI 版本，不会启动推理。使用新话题发起任务，使用返回的消息 ID 查询结果。可从标准输入发送多行任务。

```sh
./home-agent probe
./home-agent new butterfly --model gpt-6.3-astra --persistent --access full < brief.txt
./home-agent get 消息ID
./home-agent follow butterfly "检查成片的帧数和循环接缝"
./home-agent wait 新消息ID
./home-agent new check --access read --effort high "检查当前目录"
```

- `--access read|write|full` 分别使用只读、工作区写入、完全访问。所有签名提交绑定消息 ID、时间、话题、正文和配置。旧版和未授权工作端会拒绝新协议。旧版 send/ask 沿用原先的规则，不能续接签名话题。
- `--effort` 支持 default、minimal、low、medium、high、xhigh、max、ultra、persistent。`--persistent` 等于 `--effort persistent`。换用其他模型时默认沿用其推理强度，支持范围取决于 Windows CLI 和账号。不会主动回退到其他模型。持续模式取消中转客户端的一小时超时，仍受账号限额、CLI 和网络情况影响。
- 新会话在任务根目录下创建 session-UUID 子目录。成功后 get 和 wait 在标准错误输出话题、CLI 会话 ID、目录及提交的执行参数，标准输出为回复。follow 只能使用同一签名方和保存的原配置。换权限或模型请另取话题。不同话题可并行运行。中转服务按原策略仅保存约 7 天。
- 在 Mac 或 Linux 可用 `sh test/signed-smoke.sh` 测试真实只读两轮会话。若有多个 Codex CLI，请用 CODEX_BIN 指定支持目标模型的原生程序。

## 先验证

使用 Node.js 24 或更新版本，无第三方运行依赖。运行 Codex 任务时，Windows 需要原生 Codex CLI 并完成登录，支持 `codex exec --ignore-user-config --json` 和 `codex exec resume`。如果只有桌面应用，先配置 CLI。命令均在解压后的程序目录执行。

- `node --test test/relay.test.mjs` 离线检查，使用临时数据库。
- `sh test/smoke.sh` 在 Mac 或 Linux 运行真实两轮问答，消耗本机 Codex 额度。使用临时随机密钥，无需部署。
- Windows 找不到 CLI 时，设定 `$env:CODEX_BIN` 为 codex.exe 或 npm 包中 bin/codex.js 的绝对路径。程序不通过 cmd.exe 或 PowerShell 执行消息。

## 一次配对

先确定公网 HTTPS 域名，使用独立服务器和持久磁盘。仅 Mac 执行一次，替换示例域名。

```sh
node relay.mjs init https://relay.example.com
```

三台机器都复制不含密钥的程序包。配置目录默认为运行命令时的 private 子目录，可通过 RELAY_DIR 指定绝对路径。通过受保护的通道分别传送配置，请勿在聊天、公共仓库或日志里粘贴密钥。

| 位置 | 只部署以下配置 | 用途 |
| --- | --- | --- |
| Mac | private/sender.json | 发信凭据和消息密钥 |
| Windows | private/home.json | 收信凭据和消息密钥 |
| Linux 云主机 | private/server.json | 两种凭据的 SHA-256 摘要 |

配对后妥善保管原始配置。端点密钥泄漏时停用旧服务，使用新目录、新密钥和新队列重新配对。不要把整个 private 目录上传到服务器。

## 中转服务

在本机调试时可将域名替换成 http://127.0.0.1:8787，并在同机执行 `node relay.mjs server`。服务只监听本机回环地址。对外使用 HTTPS 反向代理，保留 Authorization 头，禁止缓存与记录请求体。无需暴露 8787 端口。服务器不需要 Codex。

Google Compute Engine 上建议使用带持久系统盘的 Linux VM。数据库必须持久化，不能直接放在临时容器文件系统。先核实个人项目结算、开发者抵扣金、磁盘、公网地址及出网费用。预算告警不会自动停止扣费。使用自己的域名指向 VM，准备 Node.js 和 Caddy。用以下模板前检查路径、域名和服务权限。

1. 将根目录的五个 mjs 文件放到 /opt/home-relay，确保 Node 位于 /usr/bin/node。将 deploy/home-relay.service 放到 /etc/systemd/system/。
2. 文件 server.json 仅含随机令牌的摘要。以 root 创建 /opt/home-relay/server.json，权限 0600。附带的服务模板已配置 LoadCredential。systemd 将在启动时提供只读凭据。队列在 /var/lib/home-relay。
3. 运行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now home-relay`。用 `curl -i http://127.0.0.1:8787/next` 验证未认证请求返回 401。
4. 将 deploy/Caddyfile 的示例域名换成真实域名，合并到 Caddy 配置并验证、重载。允许 HTTPS 以及证书验证所需端口。再次从 Mac 请求公网 /next，预期 401。

## Windows 端（传统模式）

使用单独的非管理员系统用户和专用工作目录。工作目录应与程序和配置分开，避免放个人文件和不受信任的项目配置。PowerShell 示例使用已创建的目录。

```powershell
codex login status
node relay.mjs worker D:\HomeTasks
```

默认每条消息均需在此终端输入 yes，Codex 使用只读沙箱。需要无人值守对话时，加 `--auto-read`。只读仍可读取该用户可访问的信息、消耗账号额度，请先隔离敏感数据。需要改文件时用 `--write` 并逐条确认，不能与自动模式同时启用。授权的是整条 Codex 任务。关闭进程就停止收信。单次处理可加 `--once`。

## Mac 端（传统模式）

```sh
node relay.mjs ask vj "记住预览用 24 帧，先只回复收到"
node relay.mjs ask vj "上次说的预览帧率是多少？"
node relay.mjs send music "给我三个 House 视觉主题"
node relay.mjs get 消息ID
node relay.mjs wait 消息ID
```

ask 自动等回复，send 只返回消息 ID。省略消息参数可以从标准输入读，避免正文留在命令历史。话题名支持中英文、数字、下划线和短横线。新话题创建新会话。同话题的工作目录和权限固定。等待 5 分钟后客户端退出，仍可凭消息 ID 查询。queued 表示待领取，claimed 表示已领取，可能在等你确认。执行失败时 get 和 wait 返回退出码 2。远端回复按外部文本处理，不要自动执行其中的命令。

## 数据和故障恢复

- AES-256-GCM 保护消息正文和回复，服务可见来源 IP、时间、大小、任务 ID 和状态。本机 CLI 可能将明文发送给对应模型服务。没有实时流式输出，Mac 需主动查询。
- 服务最多保存 5000 个任务，按创建时间保留约 7 天。工作端拒绝超过 24 小时的请求。两端需校准时间。单次请求上限 256 KiB，超长回复截断。
- 同一个任务 ID 只执行一次。工作端先写执行记录再调用 Agent，重启后重传已缓存回复。执行中断时标记状态不明，不自动重跑。重发新 ID 前先核实原任务。若领取后本地数据库丢失，队列会等待原工作端，应从备份恢复。保留 home.sqlite 和本机 Agent 会话。工作端本地数据库包含历史回执和会话映射，需自行管理保留期。

## Google Cloud 独立虚拟机（无需域名）

与上面的 Caddy 部署方式二选一。本版本通过 Google Cloud 已认证的串口输出获取服务器公钥证书，客户端仅对此连接使用指定证书，系统信任库保持不变。私钥留在 VM。服务器证书有效期 365 天，提前安排换证并安全更新两端配置。仅向公网开放 TCP 443，不开放 SSH。管理依赖 Google Cloud 控制面。

先确认赠金已应用、项目开通 Compute Engine 且允许创建资源、已设置预算告警。创建脚本按用量计费，限全新专用项目执行一次。指定 PROJECT 为项目 ID，RELAY_DIR 为尚不存在的绝对目录。创建脚本会生成全新密钥，无需事先 init。

```sh
export PROJECT='your-project-id'
export RELAY_DIR="$HOME/.home-relay"
bash deploy/gce-create.sh
# 等待启动脚本完成，再验证并将公钥证书写入两端配置。
bash deploy/gce-verify.sh
```

验证成功后将 home.json 单独安全传到 Windows。若首次启动失败，先查实例串口输出和保留地址状态，避免空置 IP 持续计费。勿重复运行创建脚本。停用时检查 VM、磁盘和保留 IP，以免产生闲置费用。

## 本次部署的客户端

Mac 上的命令为 `home-agent ask vj "消息内容"`，异步使用 `home-agent send vj "消息内容"` 和 `home-agent get 消息ID`。凭据位于 ~/.home-relay。

Windows 端将 Home-Codex-Windows.zip 解压到用户本地的非同步文件夹。需要 Node.js 24+ 和已登录的 Codex CLI。

1. 双击 Check.cmd 检查 TCP 和 HTTPS。使用随机凭据得到 HTTP 401 是预期结果。此步骤无需 Codex 登录，不发送任务。若配对完成，还会验证工作端凭据。
2. 双击 Start.cmd，输入通过另一安全通道获取的配对码。输入不回显。配对码可重复解密此压缩包，应与包分开保管，勿发送给聊天机器人。程序将工作端凭据保存在 %LOCALAPPDATA%\HomeCodexRelay。
3. 选择 1 逐条确认，或 2 在本次运行期间自动处理只读任务。保持窗口打开。工作目录位于 %USERPROFILE%\HomeCodexTasks。只读权限仍有数据读取风险。实际任务需要工作端账号、地区和网络支持 Codex 服务。

服务器不运行模型。没有授予虚拟机 Google Cloud 服务账号权限，因此访客代理无法推送 Cloud Logging，排查启动问题可在项目里查看串口输出。

## 无人现场配对

适用于用户能向 Windows Codex 发消息、但无法在 Windows 桌面输入配对码的情况。将 windows/remote-pair.mjs 复制到已解压的 Windows 客户端目录，与 pair.json 同级。管理员应先确认安装包和脚本来源，客户端配置保存在当前 Windows 用户的本地目录。

1. 在 Windows 客户端目录执行 `node remote-pair.mjs request`，把 HCR1- 开头的公开请求通过可信渠道交给 Mac 的拥有者。私钥留在 Windows。
2. 在 Mac 上核实请求确实来自本人电脑。在仓库根目录执行 `RELAY_DIR="$HOME/.home-relay" node windows/remote-pair.mjs approve 'HCR1-...'`。只把 HCA1- 开头的加密回复交回原设备。回复有效期 30 分钟，请确认两边系统时间准确。
3. Windows 执行 `node remote-pair.mjs accept 'HCA1-...'`。工具会用本机临时私钥解密，通过标准输入交给原有 pair.mjs，验证服务器后写入配置并删除临时私钥。执行 `node check.mjs` 核验身份。原有手动配对码仍有效，请妥善保管。
4. 用户授权无人值守只读后，按 [Windows Skill](skills/home-agent-relay/SKILL.md) 启动进程。只读仍能读取本机用户可访问的信息。服务不能唤醒关机或休眠的电脑。

仓库不含实际安装凭据。使用 windows/package.sh 重新生成不同安装包时，需同步更新分发给用户的 Skill 内的 SHA-256。
