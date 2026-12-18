# Home Agent Relay

v4 将 Mac 的签名请求交给家里 Windows。Codex 和 Kimi Code 默认在本机 CLI 执行，桌面负责展示。不同话题使用独立目录、默认不限并发，同一话题按顺序执行。Claude、Antigravity、Qoder 仍使用桌面适配器。原有配对可以沿用。

## 主入口与独立任务

Supervisor 持有 SSE 连接，独立处理 `home-agent status`、`probe`、`parallel`、`restart` 和签名更新。更换 Worker 不重建 SSE。使用新版启动器后，status 应显示 owner=supervisor 和 worker=ready。推荐用 `home-agent run --agent codex "任务"` 或 `home-agent run --agent kimi "任务"`。看到 `coordinator=codex` 后，run 调用有记忆的只读 Codex 主会话拆解任务，子会话分别执行。主对话会收到任务正文和近期子任务回复摘要。仅希望指定 Agent 直接接收任务时用 new。明确要续聊时使用回执中的话题。参见[签名发布、部署和自动回滚](docs/push-and-updates.md)。

## 由 Windows 选择会话

当 `home-agent probe` 返回 `chat=auto`，可用 `chat` 沿用固定话题。Mac 只传话题、消息和明确指定的选项。Windows 在轮到这条消息执行时查本地记录，首次创建，以后沿用会话、目录、Agent 和权限。回执中的 `decision` 表示 new 或 follow。按话题精确匹配，不猜测其他话题。参数冲突时停止，换新话题可另开对话。

```sh
home-agent chat butterfly --agent kimi "设计机械蝴蝶"
home-agent chat butterfly "把翅膀改为红色"
```

## 新建与续聊

```sh
export RELAY_DIR="$HOME/.home-relay"
./home-agent probe
./home-agent new render --agent codex --model gpt-6.3-astra --persistent --access full < brief.txt
./home-agent new review --agent kimi "请记住测试代号 cedar，只回复收到"
./home-agent follow review "刚才的代号是什么？"
./home-agent get 消息ID
./home-agent wait 消息ID
```

- 新建和续聊返回排队 ID。get 和 wait 返回最终消息，标准错误输出会话信息。等待超时后继续查询原 ID。probe 中 cli 表示可运行的版本，desktop 表示窗口，agents 表示默认路由。版本和窗口不能证明模型授权成功。
- Codex 使用 [exec --json](https://learn.chatgpt.com/docs/non-interactive-mode) 的原生会话 ID，续聊按该 ID resume。默认 gpt-6.3-astra、persistent、full。--access read、write 和 full 分别对应只读、工作区可写和完全访问。完全访问可以修改 Windows 用户有权限的其他目录。持续模式不设一小时超时。
- 新建时通过 [Codex 桌面深链](https://learn.chatgpt.com/docs/app/commands) 请求打开同一线程。回执 thread-open-requested 仅代表已提交打开请求。不要让桌面与 CLI 同时向同一会话写入。
- Kimi 使用 [Kimi Code CLI](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command) 的 --prompt 和 --session。每个话题在独立目录中验证唯一会话，遇到占用或歧义停止。使用 Kimi 本机默认模型和非交互权限，可能自动写文件和联网，正文出现在本机进程参数中，不要传密钥。需要具备 session list --cwd ... --json 的版本。
- Kimi 识别到新会话后尝试唤起 [Kimi Code Desktop](https://www.kimi.com/code/docs/kimi-code-desktop/project-and-session-management.html) 共享列表。shared-history 表示使用该列表，可能需要手动刷新、选择目录或会话。未找到可靠的指定会话跳转方式。普通 Kimi Work 不等同于 Kimi Code Desktop。
- 两端需在同一 Windows 账号和相同的应用数据目录运行，避免混用 WSL。可用 CODEX_BIN、HOME_AGENT_KIMI_BIN 指向本机可信的 CLI 绝对路径。工作端设置 HOME_AGENT_SHOW=off 可关闭唤起。manual、open-failed 或 disabled 不影响执行结果。未登录、模型不可用、会话被占用时不会自动切换 Agent 或重试。
- v4 新建和续聊单独签名。v3 历史话题继续走桌面，客户端升级期间可用 --desktop 显式发送 v3 格式的新建或续聊请求。v2 历史回执仍可查，未保存执行方式的老话题不自动接管。并发限制用 `./home-agent parallel 2` 或 `./home-agent parallel unlimited`。

## 显式桌面模式

- Codex 需预先选择 GPT-6.3-Astra、持续模式、完全访问。客户端要能显示相应选项。使用[官方链接](https://learn.chatgpt.com/docs/app/commands)打开不指定路径的新聊天并预填随机标记，由桌面客户端管理工作目录。不会自动信任新文件夹。正文经输入控件传入。支持 Windows 的 Codex 和 ChatGPT 进程名。确认权限时只读取勾选状态，不调整选项。若桌面已选“高”，可显式传入 `--effort high`。其余客户端沿用应用设置，使用新建对话按钮。应用须已登录，窗口唯一，能通过辅助功能明确定位输入框和发送按钮。Claude 需处于 Code 模式。
- 每个话题绑定一个随机 HAR 标记。客户端续聊时需要显示含该标记的原消息。Codex 会尝试在本机只读查询与首条消息的随机标记唯一匹配的桌面会话 ID，以官方链接重新打开，再验证窗口。其他应用需手动保留对应对话。不会接管由终端创建的旧话题。回执中的标识是中转关联键，不能当作厂商会话 ID。客户端有本地索引时，Codex 会按原生会话 ID 和本轮消息 ID 只读查询最终回复。其余情况通过无障碍控件核对每轮独立的首尾标记，模型未输出标记或切换窗口可能使回执不可用。连续两分钟未看到忙碌状态和可验证的回复将停止等待，不会取消客户端任务。遇到不确定结果先检查客户端。
- 新建话题时直接使用客户端的新建入口，原对话有草稿或正在生成也可尝试。中转不会清除原文或点击停止。Codex 需要新输入框只含本次随机标记，其他客户端要求新输入框为空且控件标识已变化。Kimi 若有两个名称相同的“新建任务”按钮，只调用一次。目标仍忙、有草稿、无法识别切换或发送前输入框改变时停止。草稿保存和原任务后台运行取决于客户端。续聊要求当前对话没有草稿、目标对话空闲且没有草稿。Codex 可从另一条仍在运行的会话跳到已核实的目标。
- Codex 和 Kimi Code 默认走 CLI，不同话题可同时执行。显式使用 `--desktop` 时，同一窗口依次提交。Codex 在本机索引确认原生会话和本轮消息正在执行后立即释放窗口，在后台按这两个 ID 等待结果。无法独立读取结果的旧客户端和其他桌面适配器仍需等窗口返回。桌面正在提交时，CLI 仍可执行，打开请求可能报告 manual，避免切走输入框。
- `probe` 显示的 running 包括已领取但正在等待窗口的任务。支持上述改动的工作端显示 codexDesktop=indexed-parallel、desktopWaiting（排队等待窗口的任务数）和 desktopBackground（已释放窗口、正在后台等回复的任务数）。`parallel 2` 限制在途数，`parallel unlimited` 恢复不限。调低上限不会取消现有任务。不要在提交期间切换窗口或同时操作输入框。
- 显式桌面模式的签名采用 v3，旧工作端拒绝 v3。探测和并发设置兼容 v2。旧版 send 和 ask 已停用。请同时更新两端。中转服务协议与配对不变。

## 安装与升级

使用 Node.js 24+。首次安装先完成下方的配对。已配对设备保留原有 home.json、home.sqlite 和签名密钥。

```sh
export RELAY_DIR="$HOME/.home-relay"
./home-agent sender-key
OUT="$HOME/Downloads/Home-Agent-v4.zip" sh windows/upgrade.sh
shasum -a 256 "$HOME/Downloads/Home-Agent-v4.zip"
```

将升级包单独交给 Windows 用户，核对摘要和 Start-Full.cmd 中的公钥。解压到新的非同步目录。先运行 `node check.mjs`，再等旧工作端全部任务回传，在确认旧进程及其创建时间后仅切换空闲工作端。不要重启桌面应用。运行 Start-Full.cmd 保持可见窗口。仅向可信 Mac 授权，此 Mac 可以启动完全访问的 Codex CLI 任务以及具有当前 Windows 账号权限的应用。运行 `npm test` 测试签名、会话绑定、调度及回执。Windows 测试额外启动一个独立的测试窗口，不使用生产账号。

## 验证

执行 `sh test/signed-smoke.sh` 使用临时密钥、只读 Codex CLI 和两个真实回合，消耗本机账号额度。可通过 CODEX_BIN 选定支持目标模型的版本。

### 显式桌面模式实测

在含测试脚本的 Windows 仓库中执行 `node test/desktop-roundtrip.mjs codex`。该命令在空闲的真实客户端新建独立对话并发送两轮测试，会使用账号额度。第二轮只追问首轮的随机口令。测试不启动工作端，也不写入线上队列。通过后从 Mac 再通过签名中转验证一次。客户端未就绪或有草稿时先保留现场。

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

1. 将根目录的全部 mjs 文件放到 /opt/home-relay，确保 Node 位于 /usr/bin/node。将 deploy/home-relay.service 放到 /etc/systemd/system/。
2. 文件 server.json 仅含随机令牌的摘要。以 root 创建 /opt/home-relay/server.json，权限 0600。附带的服务模板已配置 LoadCredential。systemd 将在启动时提供只读凭据。队列在 /var/lib/home-relay。
3. 运行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now home-relay`。用 `curl -i http://127.0.0.1:8787/next` 验证未认证请求返回 401。
4. 将 deploy/Caddyfile 的示例域名换成真实域名，合并到 Caddy 配置并验证、重载。允许 HTTPS 以及证书验证所需端口。再次从 Mac 请求公网 /next，预期 401。

## 数据和故障恢复

- AES-256-GCM 保护消息正文和回复，服务可见来源 IP、时间、大小、任务 ID 和状态。CLI 或桌面应用可能将明文发送给对应模型服务。wait 接收完成通知后取回最终回复，不转发逐字输出。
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

## 无人现场配对

适用于用户能向 Windows Codex 发消息、但无法在 Windows 桌面输入配对码的情况。将 windows/remote-pair.mjs 复制到已解压的 Windows 客户端目录，与 pair.json 同级。管理员应先确认安装包和脚本来源，客户端配置保存在当前 Windows 用户的本地目录。

1. 在 Windows 客户端目录执行 `node remote-pair.mjs request`，把 HCR1- 开头的公开请求通过可信渠道交给 Mac 的拥有者。私钥留在 Windows。
2. 在 Mac 上核实请求确实来自本人电脑。在仓库根目录执行 `RELAY_DIR="$HOME/.home-relay" node windows/remote-pair.mjs approve 'HCR1-...'`。只把 HCA1- 开头的加密回复交回原设备。回复有效期 30 分钟，请确认两边系统时间准确。
3. Windows 执行 `node remote-pair.mjs accept 'HCA1-...'`。工具会用本机临时私钥解密，通过标准输入交给原有 pair.mjs，验证服务器后写入配置并删除临时私钥。执行 `node check.mjs` 核验身份。原有手动配对码仍有效，请妥善保管。
4. 用户明确授权桌面访问后，按 [Windows Skill](skills/home-agent-relay/SKILL.md) 启动进程。服务不能唤醒关机或休眠的电脑。

仓库不含实际安装凭据。使用 windows/package.sh 重新生成不同安装包时，需同步更新分发给用户的 Skill 内的 SHA-256。
