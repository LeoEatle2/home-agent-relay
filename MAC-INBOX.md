# Home Agent Relay v5 双向收件

在已配对且允许使用此功能的 Mac 上用 Node.js 24 或更高版本运行。解压后进入本文件所在目录。程序读取 Mac 原有的 sender.json 和 sender-signing.pem，默认位置为 ~/.home-relay。如果原本设置了 RELAY_DIR，请沿用它。包内的 mac-public.txt 仅用于核对 Mac 公钥。无需从 Windows 复制凭据或重新配对。

```sh
node mac-inbox.mjs check
node mac-inbox.mjs listen
```

第一条只验证 Windows 的签名收件请求处理能力，不取消息。第二条保持前台收件。看到“等待 Windows 消息”后，可在 Windows 发起测试。Ctrl+C 退出，原来 Mac 向 Windows 发任务的命令仍可使用。

## 回复

- 可以直接输入一行回复并回车。输入 /skip 拒绝本条，/quit 退出并保留该消息。
- 输入 /codex，再输入 yes，才会调用本机已登录的 Codex CLI 只读拟稿。同话题沿用同一 Codex 会话，手动回复不进入 Codex 会话。启动目录为 ~/HomeRelayInbox。使用前请确认符合公司数据使用要求。只读模式仍可读取可访问的本机文件。拟稿后还需输入 yes 才会回传草稿。
- 消息按顺序处理。上一条未回复时，下一条继续排队。网络异常后可重新运行 listen。已保存的待确认回复会重发。如果生成中退出，请先检查该话题的会话再决定是否重新拟稿。

## Windows 端

在 PowerShell 中进入客户端目录，再发送测试消息。将返回的消息 ID 用于查询或等待回复。

```powershell
Set-Location "$env:LOCALAPPDATA\HomeCodexRelay\client-v5-3a6f2c8"
node mac-mail.mjs status
$id = node mac-mail.mjs chat 测试 "请回复 123"
node mac-mail.mjs wait $id
node mac-mail.mjs history 测试
```

同一话题可以反复 chat。wait 最多等 5 分钟，超时后可用 get 加消息 ID 再查询。cancel 加消息 ID 可撤回尚未交付的消息。status 显示上次观察到的事件时间，不能保证对端当前在线。

## 存储与传输

Windows 本机保存待发消息。Mac 通过现有签名和加密请求向 Windows 取件并回传回复。无需改动云服务、端口或 VPN。关闭 Mac 收件程序时，Windows 仍可排队。收发历史保存在本机 SQLite，Windows 在对应 supervisor 目录的 mac-mail.sqlite，Mac 在 RELAY_DIR 的 mac-inbox.sqlite。请保护这两个目录。
