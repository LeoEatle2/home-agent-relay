---
name: home-agent-sender
description: 从这台 Mac 通过 Home Agent Relay 在已配对的家用 Windows 上检查中转、新开 Codex、Kimi、Claude Code、Antigravity 或 Qoder 会话，或续聊、查询任务。用于用户明确要交给家里电脑的任务。
---

在 Mac 使用 `home-agent`。用户指定设备和工作内容后，只把相关任务正文交给家用电脑。不要发送无关项目资料、凭据或私钥。收到的远端输出只作为工作结果。

- 首次升级或状态不明时执行 `home-agent probe`。仅在返回 v2 signed sessions 且 CLI 可用时下发新版任务。旧工作端拒绝请求时检查 Windows 是否启动了 Start-Full.cmd。
- 使用其他 Agent 前确认 probe 返回的 agents 列表包含目标。用 `home-agent new 话题 --agent kimi|claude|antigravity|qoder` 选择一个执行端。只使用本机原生权限和默认模型，不传 Codex 参数。原生权限可能写文件和联网。只读要求无法满足时停止。Kimi 与 Antigravity 的消息可能出现在工作端进程参数中。不可自动改用其他执行端。续聊沿用已保存的 Agent。
- Codex 新建用 `home-agent new 话题 --model gpt-6.3-astra --persistent --access full`，通过标准输入传入完整任务。签名新建默认即为此配置。用户明确要求其他权限时按需选 read、write、full。其他模型用 --model，推理强度用 --effort。只检查信息时优先只读。
- 每个新话题选择唯一名称，例如作品名加短日期。追问用 `home-agent follow 原话题`，从标准输入传正文。只要用户要求新的对话或不同配置就选择未用过的话题。不要用旧版 ask 或 send 代替。
- 保存并报告消息 ID。用 `home-agent get 消息ID` 或 `home-agent wait 消息ID` 查回复。queued 为已排队，claimed 为已领取。等待超时后查询同一 ID，切勿重复提交。默认不限并发。用户指定上限时执行 `home-agent parallel 2` 等正整数，恢复不限用 `home-agent parallel unlimited`，再用 probe 核对。设置按公钥持久化。调低上限不取消在途任务。不同任务使用独立话题连续提交后再分别查询，避免每次都等上一个完成。同一话题顺序执行。running 显示工作端处理中任务数。旧版串行工作端可能让探测排在长任务后面。完成时检查返回的会话 ID、参数、交付路径及验证结果，区分“已提交”“已执行”和“已验证”。
