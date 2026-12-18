---
name: home-agent-relay
description: 安装、配对和诊断家中 Windows 的 Home Agent Relay 桌面客户端工作端。
---

仅使用 Windows 当前用户的桌面应用，不通过 CLI 启动任何 Agent。保护密钥、私有配置与会话库。不得停用安全设置、重启应用或影响现有任务。

- 需要 Node.js 24+、已登录桌面、可访问的 Windows UI Automation 控件。首次安装使用独立取得并核对摘要的包和 Start.cmd 完成配对，配对码由用户输入。已配对设备保留 %LOCALAPPDATA%\HomeCodexRelay 的 home.json、home.sqlite。不要重复配对。
- 新包必须包含 desktop.mjs 和 desktop.ps1。核对分发摘要及 Start-Full.cmd 内的 Mac 公钥。在独立目录执行 node check.mjs。只在用户允许升级、工作端无任务且确认具体旧进程后切换。保留可回滚的旧目录，不能并行运行两个工作端。不要重启桌面客户端或改动其他程序。
- 开启已授权的 Start-Full.cmd。Codex 桌面需选择 GPT-6.3-Astra、持续、完全访问。其他平台沿用本地模式。Windows Codex 可能以 ChatGPT.exe 运行。保持唯一可识别的窗口。新建时允许原对话有草稿或忙碌，只向已确认且空闲的新对话发送。续聊时保留草稿和忙碌检查。新话题不指定工作目录，不批准文件夹信任。可从完整仓库运行 node test/desktop-roundtrip.mjs codex 实测，需用户已同意用真实桌面账号发送两轮测试。中转不会调用 CLI 代替不可用的窗口。
- 让 Mac 用 home-agent probe 确认 v3 desktop-only。新建独立测试话题，发送随机口令，等回复后在原话题追问，核对两轮及原窗口。检测到窗口不等于完成测试。查询失败先核对现场，不自动重发。
