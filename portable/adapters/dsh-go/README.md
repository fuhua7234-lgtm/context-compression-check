# dsh-go 适配

发行包的 `dsh-go-plugin` 和本目录里的 `local-context-archive` 是同一个插件，选择一份安装到聊天实际运行的引擎。安装后重启引擎。这个入口会出现在每个聊天里，各聊天的存档状态单独保存。

## 在手机上使用

1. 打开要继续的聊天，进入「信息 → 查看本会话存档」，或从「插件」打开「对话续航」。进入面板可以直接查看本会话状态。
2. 新聊天默认关闭。要记这段聊天时，点「开启本会话存档」。同一部小说继续用原聊天，写另一部就开新聊天，再按需要开启。开启后收到的消息会陆续入档。旧聊天中的人物和进度，可以先用一条短的接续说明带过来。
3. 暂停时点「关闭本会话存档」。插件从此刻停止新增归档和回填参考。已有对话与存档可以继续保留。
4. 想要长一点的回复，可以说「从上一幕接着写，本轮约 800–1200 个中文字，沿用人物设定和时间线。缺失的设定只查必要条目」。需要找早期剧情时，点名要查的原话或伏笔。

「对话续航」的状态区显示写入确认和主主题切换提醒。只有在本会话出现待确认的新主题时才处理对应选择。压缩由 DSH 运行，面板的「已确认压缩」是插件在本会话记录到的次数。

普通回合继续记录消息。DSH 自动回填使用上一次确认压缩时保存的短参考，并在压缩、画像更新或会话规则变更后反映新内容。精确找原话时可以查询本地记录。DSH 的「上下文」百分比由宿主统计，查看存档状态请用「对话续航」面板。 [DSH 用量说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/token-meter/README.md)

## 小说撑不到设定字数时

若希望每轮续写都按本会话的已确认字数规则验收，可以保存 ID 为 `novel-word-count` 的规则，例如「本会话每轮续写的小说正文写 300–400 个中文汉字。」预览并确认一次，继续在同一聊天写作。v0.6.2 已确认的同格式规则可继续使用。

在支持流式验字的 DSH 引擎中，对话续航会先检查最终小说正文，过短或过长时尝试重写一次。校验使用实际汉字数，思考、草稿和排版符号不计。若仍不达标，会说明这轮没写够或超出了范围。重写可能多用一次模型请求。你也可以说「这轮不用验字」，临时绕过该范围。普通问答和规则管理照常处理。

可用 MCP 或 CLI 对自己的稿子单独验字。 [正文校验说明](../../../references/verified-fiction.md)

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
