# DSH 桌面与 Web 适配

此 Cordis 插件监听实时会话事件，并通过 `systemPrompt.context` 注入摘要。新会话默认关闭。

```bash
dsh plugin --profile web add /absolute/path/portable/adapters/dsh
node /absolute/path/portable/bin/ca.mjs status --session ID
node /absolute/path/portable/bin/ca.mjs on --session ID
node /absolute/path/portable/bin/ca.mjs off --session ID
```

把路径和 profile 替换为本机设置，安装后重启 DSH 引擎。DSH 与 CLI 都按 `CA_HOME`、`DSH_HOME/context-archive`、`~/.context-archive` 的顺序选根目录。确保两者的环境配置一致。支持的 DSH 版本见 `package.json` 的 `engines.dsh`。
