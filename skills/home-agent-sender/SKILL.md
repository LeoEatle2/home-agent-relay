---
name: home-agent-sender
description: 从 Mac 查询家里工作端，向 Codex、Kimi、Claude Code、Antigravity 和 Qoder 桌面客户端发送任务并续聊。
---

所有平台均须使用家中桌面客户端。禁止用 Agent CLI 开对话、续聊或自动回退。旧工作端仅可查询历史回执或探测。

1. 先运行 home-agent probe。确认 v3 desktop-only，且 agents 中有目标。列表仅表示窗口探测成功。出现 v2、缺少目标、目标对话忙或无法确认时，报告限制，不通过其他执行端代发。
2. 使用 home-agent new 话题 --agent codex（或 kimi、claude、antigravity、qoder），用标准输入传入正文。Codex 保持完全访问、GPT-6.3-Astra、持续模式。如果客户端已选“高”且用户指定高强度，显式传 --effort high。只读查询时要求只读操作，不擅自修改权限。避免发送敏感信息。
3. 追问使用 home-agent follow 原话题。Codex 通过桌面索引和随机标记匹配原话题，其他平台需在桌面保留含标记的会话。不能接管旧 CLI 话题。新建话题可使用客户端的新建入口，保留原任务和草稿。续聊时不要切换无关任务或操作草稿。
4. 保存消息 ID，使用 home-agent get 消息ID 或 wait 消息ID。超时不重发。标记只用于关联桌面回执，不是原生会话 ID。核对交付物，区分领取、运行和完成。
