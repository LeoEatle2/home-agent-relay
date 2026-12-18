---
name: home-agent-sender
description: 从 Mac 通过 Home Agent Relay 连接家用 Windows。新开、续聊和查询 Codex、Kimi Code、Claude Code、Antigravity 或 Qoder 任务，核对执行和桌面展示状态。
---

先执行 `home-agent probe`。v4 hybrid 的 agents 是可用默认路由，cli 是已探测到的 CLI 版本，desktop 是已探测到的窗口。均不能证明登录有效。v3 desktop-only 仅可用 --desktop 兼容模式，v2 仅查询。不要因调用失败自动切换路由或重复发送。

- 看到 coordinator=codex 后，常规新任务用 `home-agent run --agent codex` 或 `home-agent run --agent kimi`，先由只读 Codex 主会话理解并分派，每个子任务新建 CLI 会话。主会话可见任务和近期结果摘要，涉及其他提供方的数据边界时请用 new 直接指定。回执 children[].topic 用于明确续聊。wait 通过 SSE 等完成通知，get 是单次查询。
- 指定固定话题且看到 chat=auto 时使用 `home-agent chat 稳定话题`，正文经标准输入。Windows 按话题决定新建或续聊，读取回执 decision。续聊省略配置以沿用原设置，要求另开就换话题。不猜最近会话。
- 旧 v4 或明确指定新建用 `home-agent new 唯一话题 --agent codex` 或 `--agent kimi`，正文用标准输入。Codex 默认 gpt-6.3-astra、persistent、full，检查类任务优先 --access read。Kimi 使用本机 Kimi Code CLI 的默认模型和原生非交互权限，提示会出现在本机命令行，不发送敏感内容。不要将 Kimi Work 当成 Kimi Code Desktop。
- Claude、Antigravity、Qoder 仍走桌面。明确需要桌面操作或维护 v3 时用 `home-agent new 话题 --desktop --agent codex`，需确认有对应窗口。Codex 桌面端要求已选 GPT-6.3 Astra、持续模式和完全访问，若用户选择高强度且桌面也是高，用 --effort high。
- 续聊用 `home-agent follow 原话题`。保持原执行方式、会话 ID、权限和目录。v3 工作端的续聊加 --desktop。不要抢占正在使用的会话，不操作草稿。
- 用 `home-agent get 消息ID` 或 `home-agent wait 消息ID` 查回执。超时继续查原 ID。不同话题用 CLI 可并发执行。running 包含已领取但等待窗口的任务。desktopWaiting 是排队等窗口的任务数，desktopBackground 是已释放窗口并独立等待回复的任务数。显式桌面模式只有确认 Codex 原生会话和本轮消息的索引后才提前释放窗口，其他桌面客户端仍会互斥。只有用户要求时调整 parallel。CLI 回执 thread 是原生 ID，桌面模式是关联标记。区分 CLI 执行成功、已请求打开窗口、实际可见和续聊验证。Kimi Code Desktop 可能需刷新共享列表。

新版 Start-Full.cmd 首次需连同独立 Supervisor 一起安装。使用 `home-agent status` 验证 owner=supervisor、events=sse、worker=ready 和 build。心跳过期时运行数可能已过时。用户要求重启才用 `home-agent restart`，等现有任务完成，再查 status 确认主进程 PID 不变、Worker PID 已更新。不能确认空闲时不强制终止进程。
