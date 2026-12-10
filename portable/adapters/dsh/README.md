# DSH 桌面与 Web 适配

此 Cordis 插件监听实时会话事件，并通过 `systemPrompt.context` 提供压缩时保存的历史参考。新会话默认关闭。普通聊天逐条记录，需要原话时按需查找。

```bash
dsh plugin --profile web add /absolute/path/portable/adapters/dsh
node /absolute/path/portable/bin/ca.mjs status --session ID
node /absolute/path/portable/bin/ca.mjs on --session ID
node /absolute/path/portable/bin/ca.mjs off --session ID
```

把路径和 profile 替换为自己的设置，安装后重启 DSH 引擎。支持的 DSH 版本见 `package.json` 的 `engines.dsh`。

## 按会话保存与核对硬性规则

把格式、用语或任务约束直接告诉助手，例如「给本会话加条硬性规则，以后每次回复只输出合法 JSON」。配置 MCP 后，由助手预览新增、修改或删除并等待你确认。已确认的规则在已开启归档的当前会话内适用。 [硬性规则与校验](../../../references/hard-rules.md)

在支持 `llm/stream` 的 DSH 引擎中，明确的文字条件由本地程序检查，确有需要时由同一模型单独进行语义复核。普通回复直接给结果，例行检查交给宿主。首稿未通过时最多修正一次，修正只使用本轮请求、预算内的完整候选和适用规则。仍未通过时只显示说明。明确要求验收或排查时可以单独用 CLI 或 MCP。

## 小说正文验字

在支持 `llm/stream` 的 DSH 引擎中，已开启存档且确认了 `novel-word-count` 的会话，可在显示前按已确认的范围校验小说续写。有上下限时首稿尽量写在范围中部。普通续写直接给正文，验字交给宿主。超出范围时至多修正一次。仍未通过时，本轮显示实际字数提示。用户也可明确要求通过 CLI 或 MCP 单独验稿。 [小说正文校验](../../../references/verified-fiction.md)

## 在对话中确认写入

插件负责发现待确认消息和提示。要让助手在用户答复后提交选择，请在实际运行会话的 DSH 引擎中配置本仓库的 MCP 服务。以下是添加到当前 Cordis profile 的插件条目，路径需要在引擎主机上可访问。示例使用明确的 `CA_HOME`，DSH 引擎也要使用同一归档目录。 [DSH 官方 MCP 客户端配置](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md#minimal-configuration)

```yaml
- id: context-archive-mcp
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: archive
    transport: stdio
    command: node
    args: ['/absolute/path/portable/bin/mcp.mjs']
    env:
      CA_HOME: '/absolute/path/context-archive-data'
```

启动后确认当前会话能调用 `mcp__archive__context_archive_topic_write`。将当前会话归档提醒中的完整会话 ID 作为 `session`，将待写入请求 ID 作为 `request`。用户确认写入后传 `action: write` 和该条用户原文 `text`。用户选择跳过时只传会话 ID、请求 ID 和 `action: skip`。如果随后出现主主题切换提示，另外等待用户选择。

## 在引擎终端处理待确认写入

把下例的变量设为实际值。先从当前会话的归档提醒核对完整会话 ID，再从状态输出读取 `topicWritePending.id`。归档目录名是哈希，完整 ID 来自当前宿主会话。用 `status` 确认会话和待处理请求都匹配后，根据用户选择执行写入或跳过之一。

```bash
export CA_HOME=/absolute/path/context-archive-data
node /absolute/path/portable/bin/ca.mjs status --session "$session_id" --json
node /absolute/path/portable/bin/ca.mjs topic-write --session "$session_id" --request "$request_id" --action write --text "$original_message"
node /absolute/path/portable/bin/ca.mjs topic-write --session "$session_id" --request "$request_id" --action skip
```

将 `original_message` 作为原文参数传入，保留空格、换行和引号。需要传递多行原文时，可以用 MCP 的结构化 `text` 参数。DSH、MCP 和 CLI 都按 `CA_HOME`、`DSH_HOME/context-archive`、`~/.context-archive` 的顺序选根目录。处理同一会话时，三者应解析到同一个引擎归档目录。
