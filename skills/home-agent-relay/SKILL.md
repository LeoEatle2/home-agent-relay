---
name: home-agent-relay
description: 安装、升级和诊断家用 Windows 的 Home Agent Relay v4。Codex 与 Kimi Code 在 CLI 执行并关联桌面，其他 Agent 继续通过桌面操作。
---

用 Windows 本人账号，保留配对、私钥、历史、登录和活跃任务。无需管理员权限。不要修改系统安全设置或重启桌面程序。

1. 核实 Node.js 24+、Codex CLI、Kimi Code CLI 和需要的桌面应用。用 Windows 原生环境，保持 CLI 与桌面使用相同用户和数据目录。Kimi Code Desktop 和普通 Kimi 是不同产品。用命令行检查版本及登录时不输出凭据。
2. 保留 %LOCALAPPDATA%\HomeCodexRelay 的 home.json、home.sqlite 和旧客户端。核对私有升级包摘要和 Start-Full.cmd 公钥，解压到新目录。确认包含 cli.mjs、desktop.mjs、desktop.ps1。运行 node check.mjs，再执行 node --input-type=module -e "import {cliAgents} from './cli.mjs';console.log(await cliAgents())"。需要指定路径时在启动环境设置 CODEX_BIN 或 HOME_AGENT_KIMI_BIN 为可信的 .exe、.js 或 .mjs 绝对路径。
3. 核对旧工作端身份，等所有任务回传后仅停止该工作端，启动新目录 Start-Full.cmd。不得双开工作端。保留可回滚目录。不要终止 Agent 任务或改自启动。切换时若本次命令由旧工作端承载，要等本条消息已回传再交接。
4. 在 Mac 运行 home-agent probe，确认 v4 hybrid 和各 CLI 版本。新版 Start-Full.cmd 启用签名更新。probe 要显示 events=sse 和 updates=signed，核对 build 与发布提交。Mac 发布用 bash deploy/publish.sh --push 等 CI 并签署当前版本。Windows 会在任务完成后自动切换，激活前失败会回滚。coordinator=codex 表示 run 经主会话拆解并创建新的执行会话，控制指令独立运行。chat=auto 表示支持在工作端按话题查找或新建会话。codexDesktop=indexed-parallel 表示工作端支持 Codex 桌面按会话后台等结果，desktopWaiting 和 desktopBackground 分别统计正在等窗口和已释放窗口等结果的任务。分别用用户授权的测试话题验证新建和续聊，核对原生会话 ID 和桌面记录。若 CLI 未登录则提示本人授权。会话被占用时请原客户端释放，不自动接管。展示失败时不要重跑任务。

新版 Start-Full.cmd 首次需连同独立 Supervisor 一起安装。使用 `home-agent status` 验证 owner=supervisor、events=sse、worker=ready 和 build。心跳过期时运行数可能已过时。用户要求重启才用 `home-agent restart`，等现有任务完成，再查 status 确认主进程 PID 不变、Worker PID 已更新。不能确认空闲时不强制终止进程。
