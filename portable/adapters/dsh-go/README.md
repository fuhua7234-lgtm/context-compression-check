# dsh-go 适配

此目录中的 `local-context-archive` 和压缩包根目录的 `dsh-go-plugin` 是同一个插件的两个打包位置，选择其中一个安装。

安装后重启引擎，在当前会话的「信息」里打开「存档开关（本会话）」。实时回合尾注显示当前会话的存档状态，也可以在「对话续航」面板切换或查看。

「对话续航」面板分别显示「新话题写入」和「主要主题切换」。后续出现主主题选择时，点「切换为主要主题」或「保留当前主题」。历史消息和长期规则继续可查。

## 确认单条新话题是否写入

若希望助手根据对话中的明确答复提交写入或跳过，在运行 dsh-go 的引擎 profile 中配置名为 `archive` 的本仓库 MCP 服务。当前会话应能调用 `mcp__archive__context_archive_topic_write`。 [DSH 的 MCP 配置示例](../dsh/README.md#在对话中确认写入)

也可以在实际引擎的终端处理。使用完整发行包中的 `portable/bin/ca.mjs`。从当前会话的归档提醒核对完整会话 ID，以 `status` 读取该会话的 `topicWritePending.id`。把下例变量替换为这些值，并根据用户的明确选择执行写入或跳过之一。

```bash
export CA_HOME=/absolute/path/context-archive-data
node /absolute/path/portable/bin/ca.mjs status --session "$session_id" --json
node /absolute/path/portable/bin/ca.mjs topic-write --session "$session_id" --request "$request_id" --action write --text "$original_message"
node /absolute/path/portable/bin/ca.mjs topic-write --session "$session_id" --request "$request_id" --action skip
```

使用与 dsh-go 引擎相同的归档根。运行在手机本机引擎时，路径须在本机引擎中可访问。运行在远程引擎时，使用远程主机上的路径和终端。
