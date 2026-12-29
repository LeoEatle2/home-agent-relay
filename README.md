# Home Agent Relay (v5)

极简跨设备 Agent 中转与任务执行系统：**独立 Supervisor 控制面 + 统一 Headless CLI 执行层 + SSE 实时推送**。

已彻底移除脆弱的桌面 UI 自动化（`desktop.mjs` / `desktop.ps1`）与双大脑主模型中转（`coordinator.mjs`）。桌面客户端仅作为原生共享会话的只读/接管视图。

## Windows 上的 Codex 会话显示

通过 `windows/Relay-Recovery.ps1` 启动时，`relay-display.mjs` 在任务执行期间登记「Relay 远程任务」分组，并维护本地的 `Relay 远程任务.md`。它每分钟复查最新会话。若新任务需要指定标题，可在正文首行写 `【会话标题：雨夜 · 第一幕】`，只填写可在侧栏显示的短名称。

系统先等 15 秒，让 Codex 自行命名。仅在默认 Relay 分组内为空标题、旧版 Relay 时间戳或与原文一致的接力来源前缀补名。依次尝试首行指定的名称、书名号内的作品名、任务类别和短编号。保留其他标题和自选分组。仅使用本机元数据，不为命名另开模型请求。

CLI 成功退出并释放写入权后，工作进程才请求桌面打开会话。执行期间直接从侧栏接管可能遇到写入冲突。此时点击任务清单中的标题进入同目录的 `Relay-Progress.html`，本机浏览器每 30 秒刷新。页面只展示每个执行中 Codex 任务最近四条可显示简报的首行，简报可能包含项目细节，请勿公开。结束后页面移除简报并恢复原对话链接。没有可用日志时可用 `ps`、`logs` 核查。显示日志中的 `metadata-verified` 表示已从 Codex 回读分组和标题，窗口是否实际显示仍取决于桌面客户端。

部署时需要同时更新工作进程和 Windows 显示脚本。签名热更新只包含工作进程模块。已配对的 Windows 主机可使用 `windows/upgrade.sh` 生成的升级包，在空闲维护窗口更新启动目录中的显示脚本和恢复脚本。请保留原配对及任务目录。单独运行 `Start-Full.cmd` 不会启动显示程序。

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
