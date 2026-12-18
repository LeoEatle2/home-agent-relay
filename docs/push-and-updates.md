# 消息通知、独立控制面与自动升级 (v5)

## 架构与控制面

Windows 通过 `Start-Full.cmd` 启动常驻 Supervisor 主进程，Supervisor 独占 SSE 长连接，并直接处理以下所有控制命令（无需经过 Worker 或任何 AI 模型）：

- `home-agent status`：返回 Supervisor/Worker PID、心跳间隔、当前与待切换版本、并发数。
- `home-agent probe`：返回 `v5 cli-only` 状态及本机已探测的 CLI 版本（`codex`、`kimi`、`claude`）。
- `home-agent ps [--limit N]`：只读查询 `home.sqlite` 的 `tasks` 表，列出运行中与最近任务（含 `jobId`、`topic`、`pid`、`cwd`、`thread`、耗时）。
- `home-agent logs <jobId|topic> [--tail N]`：直接读取 `<RELAY_DIR>/logs/<jobId>.log` 尾部内容，长任务执行期间或 Worker 卡死时均可实时查看。
- `home-agent cancel <jobId|topic>`：向 Worker 发送取消指令，并在 Worker 失联时直接按记录的 `pid` 终止进程树。
- `home-agent parallel <N|unlimited>` / `home-agent restart`：动态调整并发上限或安全排水重启 Worker。

普通任务（`run`、`chat`、`new`、`follow`）由 Worker 直接启动对应原生 CLI 子进程执行，不再经过第二层主模型中转，支持 `--cwd <绝对路径>` 绑定已有项目目录。

## 发布与空闲窗口热更新

- 已配对 Mac 在干净的 `main` 工作区执行 `bash deploy/publish.sh --push`：自动推送提交、等待 GitHub Actions（Windows + Linux）全部通过，再将 9 个核心模块经 gzip 压缩与 Ed25519 签名（目标 `windows-worker-v3`）上传到中转服务并读回校验。
- 收到新版本时：若 Worker 当前空闲（无在途任务），立即切换；若正在执行长任务，新版本以 `pendingBuild` 排队，**期间不阻塞其他新任务提交**，一旦所有活跃任务结束（进入空闲窗口）自动切换；也可随时通过 `home-agent restart` 立即触发排水切换。
- 候选版本在 45 秒内未报告 IPC `ready` 或提前退出时自动回滚到上一稳定版本，并记录 `failedBuild`。
- 首次从旧版（v3/v4）迁移到 v5 需替换包含新 `Start-Full.cmd` 与 Supervisor 的程序目录；原有 `%LOCALAPPDATA%\HomeCodexRelay\home.json`、`home.sqlite` 与配对密钥完全保留，无需重新配对。
