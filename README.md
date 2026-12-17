# Home Codex Relay

Mac 通过 HTTPS 发消息，Windows 主动拉取，在家用账号的本地 Codex CLI 中新建或继续指定话题，回传最终文本。两台电脑不用互联。视频和大文件另走 Drive。只支持一对设备、单队列，按入队顺序执行。没有桌面控制，也不会合并两边已有聊天记录。

## Windows 桌面端显示

新版 Windows 工作端默认把新话题显示在同一 Windows 用户、同一 Codex 账号和 `CODEX_HOME` 的 Codex 桌面端「最近」列表中，标题为 `Mac · 话题名`。首条消息写入后可见，桌面端列表可能需要刷新。不会自动置顶。续聊沿用原会话，保留手动改名。旧版创建的隐藏会话不会自动迁移。

工作端用本机 `codex app-server` 的标准输入输出创建并命名空会话，再由原有 `codex exec resume` 路径执行唯一一轮任务。桌面端可查看记录，运行状态和最终结果以工作端和 Mac 的 `get` 为准。任务运行时不要同时从桌面端向同一会话发送指令。

已配对的 v2 工作端只需在空闲时将同一版本的 `desktop.mjs` 和 `worker.mjs` 放在 `relay.mjs` 旁，再用原方式启动。保留配对、数据库和签名公钥。Mac 和服务器无需升级。旧 CLI 无法初始化桌面会话时会打印警告，回退到原 CLI 模式。开始执行后失败不会自动重跑。在工作端启动前设置 `RELAY_DESKTOP=0` 可关闭，其他系统可设置 `RELAY_DESKTOP=1` 试用。

## v2 签名会话（已配对设备）

Mac 可在每次新建会话时选择模型、推理强度和权限。仅在信任的个人设备上启用。签名任务的默认值为 `gpt-6.3-astra`、`persistent`、`full`。完全访问使用当前 Windows 账号的本机权限，Codex 可以联网、修改和删除该用户能访问的文件。独立任务目录只用于整理文件，无法限制完全访问的范围。不要把发信凭据或签名私钥交给其他人。

1. 在 Mac 项目目录运行以下命令。首次会创建 Ed25519 签名密钥，私钥保存在 `$RELAY_DIR/sender-signing.pem`。在 Windows 启用前单独核对公钥和升级包摘要。

```sh
export RELAY_DIR="$HOME/.home-relay"
./home-codex sender-key
OUT="$HOME/Downloads/Home-Codex-Upgrade-v2.zip" sh windows/upgrade.sh
shasum -a 256 "$HOME/Downloads/Home-Codex-Upgrade-v2.zip"
```

2. 将升级包传给家用 Windows。按 [Windows 工作端指南](skills/home-codex-relay/SKILL.md) 保留配对和数据库，停止空闲的旧工作端后启动 `Start-Full.cmd`。也可在新客户端目录显式执行 `node relay.mjs worker 工作目录 --trust-full Mac公钥`。仅此进程信任指定公钥。关闭该进程，切回原有只读启动方式即可停止受理新的签名任务。不更改 Windows 启动项或云服务。切换前请确认没有任务执行。
3. 在 Mac 按需运行以下命令。probe 仅验证连接、签名与 CLI 版本，不会启动推理。使用新话题发起任务，使用返回的消息 ID 查询结果。可从标准输入发送多行任务。

```sh
./home-codex probe
./home-codex new butterfly --model gpt-6.3-astra --persistent --access full < brief.txt
./home-codex get 消息ID
./home-codex follow butterfly "检查成片的帧数和循环接缝"
./home-codex wait 新消息ID
./home-codex new check --access read --effort high "检查当前目录"
```

- `--access read|write|full` 分别使用只读、工作区写入、完全访问。所有签名提交绑定消息 ID、时间、话题、正文和配置。旧版和未授权工作端会拒绝新协议。旧版 send/ask 沿用原先的规则，不能续接签名话题。
- `--effort` 支持 default、minimal、low、medium、high、xhigh、max、ultra、persistent。`--persistent` 等于 `--effort persistent`。换用其他模型时默认沿用其推理强度，支持范围取决于 Windows CLI 和账号。不会主动回退到其他模型。持续模式取消中转客户端的一小时超时，仍受账号限额、CLI 和网络情况影响。
- 新会话在任务根目录下创建 session-UUID 子目录。成功后 get 和 wait 在标准错误输出话题、CLI 会话 ID、目录及提交的执行参数，标准输出为回复。follow 只能使用同一签名方和保存的原配置。换权限或模型请另取话题。无法同时并行执行多个任务。中转服务按原策略仅保存约 7 天。
- 在 Mac 或 Linux 可用 `sh test/signed-smoke.sh` 测试真实只读两轮会话。若有多个 Codex CLI，请用 CODEX_BIN 指定支持目标模型的原生程序。

## 先验证

使用 Node.js 24 或更新版本，无第三方运行依赖。Windows 需要原生 Codex CLI 并完成登录，支持 `codex exec --ignore-user-config --json` 和 `codex exec resume`。如果只有桌面应用，先配置 CLI。命令均在解压后的程序目录执行。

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

- AES-256-GCM 保护消息正文和回复，服务可见来源 IP、时间、大小、任务 ID 和状态。Codex 按各自账号处理明文。没有实时流式输出，Mac 需主动查询。
- 服务最多保存 5000 个任务，按创建时间保留约 7 天。工作端拒绝超过 24 小时的请求。两端需校准时间。单次请求上限 256 KiB，超长回复截断。
- 同一个任务 ID 只执行一次。工作端先写执行记录再调用 Codex，重启后重传已缓存回复。执行中断时标记状态不明，不自动重跑。重发新 ID 前先核实原任务。若领取后本地数据库丢失，队列会等待原工作端，应从备份恢复。保留 home.sqlite 和本机 Codex 会话。工作端本地数据库包含历史回执和会话映射，需自行管理保留期。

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

Mac 上的命令为 `home-codex ask vj "消息内容"`，异步使用 `home-codex send vj "消息内容"` 和 `home-codex get 消息ID`。凭据位于 ~/.home-relay。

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
4. 用户授权无人值守只读后，按 [Windows Skill](skills/home-codex-relay/SKILL.md) 启动进程。只读仍能读取本机用户可访问的信息。服务不能唤醒关机或休眠的电脑。

仓库不含实际安装凭据。使用 windows/package.sh 重新生成不同安装包时，需同步更新分发给用户的 Skill 内的 SHA-256。
