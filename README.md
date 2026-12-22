# Home Agent Relay (v5)

极简跨设备 Agent 中转与任务执行系统：**独立 Supervisor 控制面 + 统一 Headless CLI 执行层 + SSE 实时推送**。

已彻底移除脆弱的桌面 UI 自动化（`desktop.mjs` / `desktop.ps1`）与双大脑主模型中转（`coordinator.mjs`）。桌面客户端仅作为原生共享会话的只读/接管视图。

## 架构概览

```text
Mac (home-agent) ──签名 + E2E加密──▶ Cloud Relay (HTTPS + SSE + SQLite)
                                           ▲
                                           │ 单条常驻 SSE 长连接
                                           ▼
Windows Supervisor (独立控制面: status / probe / ps / logs / cancel / parallel / restart / 签名自更新)
   └── Worker 子进程 (任务调度 + 并发隔离 + 日志落盘 + 进程树取消)
         ├── Codex CLI   (codex exec --json / resume + codex://threads/<id> 深链展示)
         ├── Kimi CLI    (kimi --prompt / --session + 共享历史展示)
         └── Claude CLI  (claude -p --output-format stream-json / --resume)
```

## 常用命令（Mac 端）

```sh
export RELAY_DIR="$HOME/.home-relay"

# 1. 控制面（Supervisor 直接响应，Worker 忙碌或卡死均可查）
./home-agent status
./home-agent probe
./home-agent ps
./home-agent logs butterfly --tail 80
./home-agent cancel butterfly
./home-agent parallel 3        # 或 unlimited
./home-agent restart

# 2. 发起 / 续聊任务（全部原生 CLI 并发，同话题顺序执行）
./home-agent chat butterfly --agent codex --cwd 'D:\Projects\butterfly' "渲染 4K 蝴蝶循环"
./home-agent chat butterfly "把粒子密度提高一倍"
./home-agent run --agent kimi "整理今天的设计方案"
./home-agent run --agent claude --cwd 'D:\Projects\app' "修复构建错误"
./home-agent new review --agent codex --access read "检查目录结构"
./home-agent follow review "继续分析依赖"

# 3. 查询结果
./home-agent get <消息ID>
./home-agent wait <消息ID>
```

## 核心特性

- **真正独立的控制面**：Supervisor 持有唯一 SSE 长连接，直接处理 `status`、`probe`、`ps`、`logs`、`cancel`、`parallel`、`restart` 与签名更新，不经过任何 AI 模型。即使 Worker 阻塞或卡死也能远程查日志、杀任务、重启或升级。
- **统一流式 CLI 执行**：支持 `codex`、`kimi`、`claude` 原生命令行；实时将进度与输出写入 `%LOCALAPPDATA%\HomeCodexRelay\logs\<jobId>.log`，并记录子进程 PID，随时可查进度（`logs`）与按进程树终止（`cancel`）。
- **工作区绑定（`--cwd`）**：`new`、`chat`、`run` 均可通过 `--cwd <本机绝对路径>` 直接在已有项目目录执行；省略则自动在 `TASK_DIR` 下创建隔离目录 `session-<jobId>`。
- **平滑无中断自更新**：发布包采用 gzip 压缩 + Ed25519 签名（远低于 256 KiB 限制）。收到新版本时，若工作端空闲立即切换；若正在跑长任务则排队等待空闲窗口，**期间不阻塞其他新任务提交**，新版本 45 秒内未就绪自动回滚。
- **保留原有配对与加密协议**：完全兼容现有 GCP 中转服务、TLS 证书与 `sender.json` / `home.json` / `sender-signing.pem`，无需重新配对。

## 打包、发布与测试

```sh
# 运行全部自动化测试
npm test
sh test/tls.sh

# 推送 main、等待 GitHub Actions Windows/Linux 全绿并发布签名更新包
bash deploy/publish.sh --push

# 为已配对 Windows 生成首次 Supervisor 升级包
export RELAY_DIR="$HOME/.home-relay"
OUT="$HOME/Downloads/Home-Agent-v5.zip" sh windows/upgrade.sh
```

### Windows 登录后自动恢复（可选）

已配对并使用 `Start-Full.cmd` 的电脑可以选择 `Relay-Recovery.ps1`。它使用同一台 Mac 的签名公钥和原有完整访问权限。只读工作端请继续使用原启动方式。

将升级包解压到本机固定目录。在原工作端空闲并退出后，先用 Windows PowerShell 运行以下命令，确认能正常启动。

```powershell
powershell.exe -NoProfile -File ".\Relay-Recovery.ps1"
```

如需登录后自动恢复，在 `shell:startup` 中备份并替换原启动快捷方式。目标填写 `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -File "脚本的绝对路径"`。只保留一个启动项。监控程序由登录用户运行，不需要管理员权限。

- 网络检查失败或主进程退出后，等待 15 秒再检查。监控程序每分钟记录主进程是否仍在运行。子进程心跳和连接超时由 Relay 自身处理。
- 查看 `%LOCALAPPDATA%\HomeCodexRelay\recovery.log`。进程存活不能证明 Mac 端消息已送达，请从已配对的 Mac 发送 `status` 确认。
- 维护时，在同一目录创建空文件 `recovery.pause`。等日志出现 `monitor paused` 后，再单独停止空闲的 Relay。移除该文件并重新打开快捷方式即可恢复。
- 如果监控程序自身退出，需要重新打开快捷方式或重新登录。电脑注销、休眠或关机时无法接收任务。
