# 消息通知和自动升级

## 使用

Windows 通过新版 Start-Full.cmd 启动一个常驻的主进程，Supervisor 独占 SSE 连接，负责鉴权、状态、并发上限、重启和更新。Worker 只通过进程间通信接收普通任务 ID 和限额，获取对应任务并回传结果。每次 `home-agent run --agent codex "任务"` 或 `home-agent run --agent kimi "任务"` 先交给同一个只读 Codex 主会话理解和拆分。主会话使用 GPT-6.3 Astra 高强度，会额外消耗 Codex 用量。它会接收本次正文和该签名方最近六项分派的简短结果，包括 Kimi 子任务。主会话只返回指令列表，不能改写签名指定的执行端、权限或目录。每个独立任务新开 CLI 对话，主会话无需等待执行完成。回执包含主会话 ID、各子任务话题和原生会话 ID。直接使用 new 可跳过主会话。需要继续时用 `home-agent follow 话题 "补充要求"`。需要让 Windows 按固定话题决定是否续聊时用 `chat`。

## 独立控制

- 首次从旧版升级必须换用新版 Start-Full.cmd 和启动器。旧版启动器无法通过更新 Worker 迁移自身。两代启动器的更新包有不同的目标标记，不混用。
- `home-agent status` 直接由 Supervisor 回复。不启动 CLI、不检查桌面。owner=supervisor、events=sse、updates=signed 表示主控已接管。worker 是子进程状态，pid 是子进程 PID，supervisor 是主进程 PID，heartbeatMs 为最近一次心跳距今毫秒数。running、active 来自最后一次子进程报告，失联时不代表当前状态。probe 另查 CLI 版本和窗口，parallel 由主控保存并通知子进程。
- `home-agent restart` 要求子进程停止接单，等本地任务完成后重启。回执只表示收到重启请求。用 status 确认父进程 PID 不变、子进程 PID 更新且状态为 ready。启动和重启都不会主动重放已开始的任务。
- Worker 每 2 秒本地报告心跳。超过 8 秒无响应报告 unresponsive。超过 15 秒，且没有分派未完成的消息、上次运行数和活跃数都为零时，主控自动替换失联的空闲子进程。若任务仍可能在跑，保留现场并继续接收控制请求。意外退出后主控退避重启。操作系统层面的主进程退出、网络中断或主机断电期间无法远程响应。

## 发布

首次先部署云端，之后再更新 Mac 和 Windows。现有配对不变。专用 GCE 实例可用 `PROJECT=项目名 RELAY_DIR="$HOME/.home-relay" bash deploy/gce-update.sh`，会短暂停机重启，保留队列、TLS 证书、认证配置及原有代码备份。旧工作端的 HTTP 接口继续可用。其他部署在反向代理上禁用流式响应缓冲和短空闲超时。

已配对 Mac 在干净的 main 工作区运行 `bash deploy/publish.sh --push`。脚本推送提交并核实 GitHub 上 main 和对应的 Windows、Linux 测试结果。然后从该提交归档构建 Windows 工作端，以本机已有签名私钥签署独立格式的发布包，上传至云端并读回校验。已经推送的当前提交用 `bash deploy/publish.sh`。仅 git push 不会签署安装包，GitHub 无需持有配对密钥。云端和 Mac 程序仍独立部署。Windows 的启动器本身需要在本机更新。

Windows 首次用 windows/upgrade.sh 生成的新包安装。核对公钥后启用 Start-Full.cmd。该签名方可以通过更新发布能以当前用户权限运行的代码。若希望手动更新，可在本地启动脚本中取消 HOME_AGENT_UPDATES=1。用 `home-agent probe` 核实 events=sse、updates=signed 以及 build 所示版本。bootstrap 表示正在运行原始安装包。生效时以远端回执为准。

## 消息和断线

Windows 使用 HTTPS [SSE](https://developer.mozilla.org/zh-CN/docs/Web/API/Server-sent_events/Using_server-sent_events) 订阅 /events。Mac 在 wait 期间只订阅对应消息的回执事件。连接就绪时读取持久队列，之后由通知、任务完成和失败重试触发读取。先写入数据库再通知，事件没有消息正文。每 25 秒发送心跳，断线后退避重连并补查。遇到认证或接口版本错误停止订阅。get 仍为单次查询，wait 最长等待五分钟，超时不取消远端任务。

## 更新和恢复

发布包只包含固定文件列表和版本清单。启动器校验 Ed25519 签名、SHA-256、版本序号、平台以及 30 天有效期。旧版、篡改包和错误签名不会触发切换。已安装版本重启仍会验签，无需因发布到期停机。

新包验证后停止接新任务，现有任务完成并尝试回传后释放 SQLite 工作端锁，新消息留在云端。新进程必须先打开本机数据库并向主控报告 IPC 就绪状态，才可保存版本并领取任务。候选版本在激活前退出或 45 秒内未就绪时，启动器恢复旧版并记下失败序号。发布更高序号来修复问题。状态保存在配对目录下的 supervisor-公钥 子目录。不要在升级中引入无法回滚的数据库迁移。此回滚只覆盖启动失败，不承诺识别启动后出现的业务错误。
