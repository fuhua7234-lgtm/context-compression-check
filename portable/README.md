# Context Archive 便携工具

需要 Node.js 20 或更高版本。所有写入要求当前会话已经显式开启。CLI 在命令行传入准确会话 ID，MCP 每次调用传入 `session`。

```sh
node bin/ca.mjs status --session demo-chat --json
node bin/ca.mjs on --session demo-chat
node bin/ca.mjs ingest --session demo-chat --role user --text "目标：确认上下文恢复记录。"
node bin/ca.mjs digest --session demo-chat
node bin/ca.mjs compact --session demo-chat
node bin/ca.mjs off --session demo-chat
```

`compact` 记录手工检查点。宿主成功压缩由适配器按证据单独记录。关闭后摘要停止注入，重新开启从新收到的事件继续。已保存的归档仍可在本地查阅。

MCP 使用 stdio，服务入口为 `node bin/mcp.mjs`。归档根依次采用 `CA_HOME`、`DSH_HOME/context-archive`、用户主目录下的 `.context-archive`。启动多个入口时保持归档根一致。

- [Codex](adapters/codex/README.md)
- [Claude Code](adapters/claude-code/README.md)
- [DSH Desktop / Web](adapters/dsh/README.md)
- [dsh-go](adapters/dsh-go/README.md)
- [通用客户端与 CLI 事件](adapters/generic/PROTOCOL.md)
