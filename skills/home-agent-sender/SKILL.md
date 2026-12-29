---
name: home-agent-sender
description: 从 Mac 通过 Home Agent Relay 连接家用 Windows。通过独立 Supervisor 控制面和原生 CLI 执行 Codex、Kimi Code、Claude Code 任务，支持并发、续聊、指定工作目录、实时日志、任务列表与取消。
---

先执行 `home-agent probe` 或 `home-agent status` 核对工作端状态（预期 `v5 cli-only`、`owner=supervisor`、`events=sse`、`worker=ready`）。CLI 版本仅代表本机已安装，不代表模型登录有效；不要因失败自动切换 Agent 或重复提交。

- 新建 Codex 项目时，在正文首行写 `【会话标题：项目名 · 具体工作】`，用实际项目和任务替换示例，控制在 36 字以内。避免路径、账号、密钥和内部话题编号。续聊保留原名。
- **固定话题自动新建/续聊（推荐）**：`home-agent chat <话题> [--agent codex|kimi|claude] [--cwd <Windows绝对路径>] [--model MODEL] [--effort LEVEL|--persistent] [--access read|write|full] < 正文`。Windows 查本地 `topics` 记录决定新建还是续聊，回执 `decision` 显示 `new` 或 `follow`。续聊时省略配置沿用原设置。
- **一次性新任务**：`home-agent run [--agent codex|kimi|claude] [--cwd <Windows绝对路径>] ... < 正文`。直接启动独立 CLI 会话，不经过额外主模型中转。
- **显式新建 / 续聊**：`home-agent new <话题> ...` 与 `home-agent follow <话题>`。Codex 默认 `gpt-6.3-astra`、`persistent`、`full`；检查类任务优先 `--access read`。
- **任务生命周期与独立控制面（由 Supervisor 直接响应，Worker 忙或卡死均可用）**：
  - `home-agent status`：查看 Supervisor/Worker PID、心跳、当前与待切换版本、并发数。
  - `home-agent ps [--limit N]`：列出运行中与最近任务（含 `jobId`、`topic`、`pid`、`cwd`、`thread`、耗时）。
  - `home-agent logs <jobId|topic> [--tail N]`：查看运行中或已完成任务的实时进度日志，无需干等 `claimed`。
  - `home-agent cancel <jobId|topic>`：立即终止目标任务进程树并释放并发槽位。
  - `home-agent parallel <N|unlimited>`：调整并发上限，不中断运行中任务。
  - `home-agent restart`：等待当前任务结束后重启/切换 Worker（如已排队新版本则立即切换）。
- **取结果**：`home-agent get <消息ID>`（单次查）或 `home-agent wait <消息ID>`（SSE 等待回执）。超时不会取消任务，可用 `logs` 看进度或继续 `wait`。
