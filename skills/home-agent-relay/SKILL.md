---
name: home-agent-relay
description: 安装、升级和诊断家用 Windows 的 Home Agent Relay v5（独立 Supervisor 控制面 + Codex / Kimi Code / Claude Code 原生 CLI 执行）。
---

用 Windows 本人账号，保留配对、私钥、历史、登录和活跃任务。无需管理员权限，不改系统安全设置，不需要模拟点击桌面窗口。

1. 核实 Node.js 24+ 及需要的原生 CLI（`codex`、`kimi`、`claude`）。保持 CLI 与桌面端使用同一 Windows 用户和数据目录，避免混用 WSL。需要指定路径时可设环境变量 `CODEX_BIN`、`HOME_AGENT_KIMI_BIN`、`HOME_AGENT_CLAUDE_BIN`。
2. 保留 `%LOCALAPPDATA%\HomeCodexRelay` 下的 `home.json`、`home.sqlite` 和旧目录以便回滚。解压新版到独立非同步目录（含 `relay.mjs`、`server.mjs`、`protocol.mjs`、`worker.mjs`、`sessions.mjs`、`agents.mjs`、`cli.mjs`、`updates.mjs`、`control.mjs`、`check.mjs`、`Start-Full.cmd`）。先运行 `node check.mjs` 验证配对和网络，再检查 CLI 探测：`node --input-type=module -e "import {cliAgents} from './cli.mjs';console.log(await cliAgents())"`。
3. 核对旧工作端进程，待旧任务安全收尾后停止旧进程，运行新目录 `Start-Full.cmd`。不得双开工作端。
4. 在 Mac 执行 `home-agent probe` 和 `home-agent status`，确认 `v5 cli-only`、`owner=supervisor`、`events=sse`、`worker=ready`、`updates=signed`。后续发布直接用 Mac 的 `bash deploy/publish.sh --push`，Supervisor 会在空闲窗口自动切换（忙碌时不阻塞新任务），激活前失败自动回滚。
5. 诊断长任务用 `home-agent ps` 和 `home-agent logs <jobId|topic>`；异常卡死用 `home-agent cancel <jobId|topic>` 或 `home-agent restart`。
