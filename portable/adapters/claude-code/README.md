# Claude Code 适配

适用于支持 `UserPromptSubmit`、`Stop`、`PreCompact`、`PostCompact` 和 `SessionStart` 的 Claude Code。使用 Node.js 20 或以上。

1. 把 `settings.example.json` 中的钩子合并到 `~/.claude/settings.json` 或项目设置。用本机绝对路径替换 `/absolute/path/portable`，保留引号。
2. 用 `node /实际路径/portable/bin/ca.mjs on --session <当前 session_id>` 开启当前会话。可用同一会话 ID 和 `off` 随时关闭。
3. `UserPromptSubmit` 与 `Stop` 将当前提示及对应回复落盘。`PreCompact` 只登记开始事件，`PostCompact` 确认完成后计一次。`SessionStart` 的 `compact` 事件会注入当前摘要。

`UserPromptSubmit` 提供已保存规则，并在检测到偏移的当前一轮带入待确认提醒。助手先确认偏移消息是写入还是跳过，之后按条件另行确认是否切换主主题。操作见 [CLI 和 MCP](../../README.md#主题偏移)。

适配器按钩子输入归档当前回合，不读取历史 transcript。开启后从下一个提交的提示开始收集文本。宿主提供稳定事件 ID 时会用其去重。没有 ID 的提示每次提交分别记录，以保留用户有意重复的内容。

[Claude Code 生命周期钩子](https://code.claude.com/docs/en/hooks)
