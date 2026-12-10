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

## 主题偏移

自动画像的默认起点是同一个已开启会话的第五次宿主确认压缩。手工 `compact` 检查点、消息和其他会话不会增加这项计数。

已开启的会话自动记录当前主题。第一条达到检测条件且与主主题相关度较低的消息会暂停自动写入。待确认期间本地归档只保存请求元数据，原文留在当前对话。选择写入才保存原文，选择跳过则放弃该条归档。默认连续两条符合条件的消息获准写入后，才会提示是否切换主主题。单条写入确认只适用于该消息。

单条归档的请求编号可从 `status --session ID --json` 的 `topicWritePending.id` 取得。用户明确选择后，使用当前会话 ID 和这个请求编号，写入时传回该消息原文。

```sh
node bin/ca.mjs topic-write --session ID --request REQUEST_ID --action write --text "已获准写入的消息原文"
node bin/ca.mjs topic-write --session ID --request REQUEST_ID --action skip
```

对应 MCP 工具 `context_archive_topic_write` 接收 `session`、`request`、`action`。选择 `write` 时还需提供 `text`，选择 `skip` 时省略正文。

用户另行明确选择切换或保留主主题后，使用以下命令之一。替换 `ID` 为实际会话 ID。

```sh
node bin/ca.mjs drift --session ID --action update
node bin/ca.mjs drift --session ID --action keep
```

MCP 使用 `context_archive_drift`，参数为 `session` 和 `action`，动作取 `update` 或 `keep`。可先用 `status --session ID --json` 检查 `pending`。处理偏移要求会话已启用且状态待确认。

`update` 将候选主题设为本会话主主题，并刷新同一目录中的 `profile.json`、`memory.md` 和 `meta.json`。以后压缩继续围绕当前主主题刷新。`keep` 保留原主主题。两种选择都保留历史消息和会话规则。

## 手动文件规则和笔记

由用户发起新增、修改或删除。规则和笔记的命令第一次调用只生成预览。助手展示准确会话、目标条目、变更前后及影响范围，等待用户单独明确确认。确认后用原参数与预览提供的票据重新调用。日志和内部状态用于查阅与恢复，已有归档保持原处。

```sh
node bin/ca.mjs notes --session ID --json
node bin/ca.mjs note-set --session ID --id follow-up --text "跟进导出验证"
node bin/ca.mjs note-set --session ID --id follow-up --text "跟进导出验证" --confirm TICKET
```

`rule-set`、`rule-remove` 和 `note-remove` 也通过同一流程提交。删除预览列出将移除的条目。MCP 使用 `confirmation` 参数传入票据。对应工具为 `context_archive_rules`、`context_archive_rule_set`、`context_archive_rule_remove`、`context_archive_notes`、`context_archive_note_set` 和 `context_archive_note_remove`，均需明确提供 `session`。

## 设置和校验硬性规则

用户可直接说「给本会话加一条硬性规则，以后每次回复只输出合法 JSON」。助手核对当前会话与已有规则，选择或复用规则 ID，再向用户预览具体变更。得到明确确认后，使用同一组参数和预览票据正式提交。

```sh
node bin/ca.mjs rule-set --session ID --id reply-format --hard --text "每次回复只输出合法 JSON。"
node bin/ca.mjs rule-set --session ID --id reply-format --hard --text "每次回复只输出合法 JSON。" --confirm TICKET
```

MCP 的 `context_archive_rule_set` 使用 `hard: true` 标为硬性，`hard: false` 改为普通。CLI 对应为 `--hard` 和 `--soft`。更新同一 ID 时，省略类型参数会保留原类型。普通规则仍提供给助手作为回复要求。

- `context_archive_check_reply` 接收准确的 `session` 和拟发送的最终文本 `text`。CLI 用 `node bin/ca.mjs reply-check --session ID --stdin`，从 UTF-8 标准输入提供同一份文本。
- 只读检查可验证合法 JSON、指定必含或禁用的字串等清晰的文字条件。在已开启归档的会话中，每条结果标为通过 `pass`、未通过 `fail` 或待复核 `review`。请按最新的最终文本核对这些规则后再发送。支持自动复核的 DSH 会话由宿主检查。 [硬性规则与校验](../references/hard-rules.md)

## 校验小说正文

对话续航按当前会话已确认的 `novel-word-count` 规则核对候选小说正文。规则文本可写 `本会话每轮续写的小说正文写 <下限>–<上限> 个中文汉字。`，将占位符换成用户为这个会话选定的整数。规则变更使用上面的预览与确认流程。没有适用规则时按当前请求正常续写，无需调用验字工具。

- MCP 使用 `context_archive_check_prose`，传入真实会话 ID `session` 和独立的最终正文候选 `text`，返回 `hanCount`、`min`、`max` 和 `pass`。调用前须开启该会话的存档，并确认保存可识别的规则。校验为只读。规则只设下限时，`max` 为 `null`。
- 终端可用 `node bin/ca.mjs prose-check --session ID --stdin`，通过 UTF-8 标准输入提供小说正文。结果仍需查看 `pass`。

## 查找与规则

- `search --session ID --query TEXT` 可配 `--mode exact`、`--role user|assistant|tool`、`--order earliest|latest|relevance`、`--before-seq`、`--after-seq` 和 `--limit`。先看命中的消息编号、角色和出处，再定位正文。首条或末条可以省略查询词，值本身以短横线开头时可用等号写法。
- `read --session ID --seq N` 支持 `--offset` 和 `--limit`。结果会区分脱敏后的已归档正文和旧版事实摘录。搜索只覆盖适配器收到并成功归档的文字。图片等内容以宿主原始记录为准。
- `rules --session ID [--json]` 列出当前规则。同一个规则 ID 用于更新已有规则。规则只在已开启的会话注入，内容放在摘要之前。
- 查询正文可使用 MCP `context_archive_search` 和 `context_archive_read`，均需明确提供 `session`。搜索序号范围使用 `before_seq` 和 `after_seq`。

归档增加按事件提交的 `records.jsonl` 供查原话，以及 `rules.json` 和 `notes.json` 供查看已保存的规则和笔记。升级前的同一版本布局仍可查保留下来的事实摘录，归档日志继续保留。同一会话 ID 的写入和搜索使用同一归档根。
