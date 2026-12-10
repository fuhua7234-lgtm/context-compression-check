# 对话续航 · Context Continuity

给 AI 长对话留一份可查的本地记录。上下文压缩、会话关闭或任务中断后，可以按消息编号找回已经保存的原话、决定和约束，再从证据处继续工作。

对话压缩后的摘要可能省略早期要求。「对话续航」先核对宿主提供的压缩证据，再到已开启的会话归档中查原文。代码库与 Skill 的标识沿用 `context-compression-check`。

## 适合谁

- 用 AI 写代码、排查故障的人，需要找回早先的报错原文、文件路径和已经确认的技术方案。
- 用 AI 做调研、写作或长项目协作的人，需要核对某条结论来自哪一轮、后来有没有改过。
- 经常分多轮推进同一任务的人，需要恢复之前明确保存的要求、规则和待办线索。

## 它能做什么

- **确认压缩情况。** 分开报告宿主确认的压缩轮次、当前压缩块数和手工检查点。缺少证据时，说明哪些问题暂时无法核实。
- **按会话保留本地资料。** 会话默认关闭。开启后自动记录当前主题的新事件，待确认的偏移消息先暂停写入。关闭即停止写入和摘要注入。归档查询使用明确的会话 ID。
- **恢复关键细节。** 按关键词、原句、路径、角色或先后顺序查找，再按消息编号分页读回。旧版事实摘录会标明覆盖范围。
- **当前会话可以保存硬性规则。** 用自然语言指定语言、格式、交付要求或其他长期约束，预览并确认后只在当前会话生效，随摘要优先回填。
- **在长会话中继续工作。** 同一个已开启会话默认累计五次宿主确认完成的压缩后，自动生成主题画像。话题偏移需经用户确认才会换主主题。

## 安装与使用

**一次下载，完整安装。** GitHub 发行版 ZIP 自带 Skill、本地 MCP 和自动归档钩子。推荐把 [AI 安装提示词](INSTALL.md#复制给-ai-的安装提示词) 发给本机的 Codex 或 Claude Code，也可以按 [手动安装说明](INSTALL.md#手动完整安装) 配置。安装完成后，归档仍按会话单独开启。

### 调用 Skill

Codex 用 `$context-compression-check`，Claude Code 用 `/context-compression-check`。也可以说「帮我确认这个会话压缩过几次，找回最早关于交付范围的要求」。助手会按当前宿主和本地归档提供的证据回答。

### 开启、暂停和恢复本地归档

归档工具需要 **Node.js 20 或更高版本**，无第三方运行时依赖。

| 平台 | 接入方式 |
|---|---|
| Codex | [配置 MCP 与生命周期钩子](portable/adapters/codex/README.md) |
| Claude Code | [配置 MCP 与生命周期钩子](portable/adapters/claude-code/README.md) |
| dsh-go | [安装插件，在当前会话开启归档](portable/adapters/dsh-go/README.md) |
| DSH Desktop / Web | [安装 Cordis 适配器](portable/adapters/dsh/README.md) |
| 其他助手或脚本 | [使用 MCP 或 CLI](portable/README.md) |

在仓库根目录运行下面的命令，把 `SESSION_ID` 替换为宿主提供的实际会话 ID。`demo-chat` 可用于 CLI 合成测试。宿主钩子验证请使用客户端显示的真实测试会话 ID。

```sh
node portable/bin/ca.mjs on --session SESSION_ID
node portable/bin/ca.mjs status --session SESSION_ID --json
node portable/bin/ca.mjs digest --session SESSION_ID
node portable/bin/ca.mjs off --session SESSION_ID
```

自动写入需要先配置宿主适配器。dsh-go 在「信息 → 查看本会话存档」打开状态面板，再按需要开启或关闭。其他入口可用上面的 `on` 和 `off`。归档关闭期间停止记录和注入。以后用同一个会话 ID 重新开启，旧记录和规则仍在，新记录从重新开启时开始。需要继续任务时，用 `digest` 查摘要，或用下方的 `search` 和 `read` 核对原话。

MCP 服务入口是 `node portable/bin/mcp.mjs`。同一宿主的钩子、CLI 与 MCP 应使用同一归档目录。设置、会话隔离和限制见 [包说明](README-PACKAGE.md)。

## 找回对话与管理规则笔记

```sh
node portable/bin/ca.mjs search --session SESSION_ID --query "交付范围" --role user --order earliest
node portable/bin/ca.mjs search --session SESSION_ID --query "D:/releases/manifest.json" --mode exact
node portable/bin/ca.mjs read --session SESSION_ID --seq 42 --offset 0 --limit 800
node portable/bin/ca.mjs rule-set --session SESSION_ID --id reply-format --hard --text "每次回复只输出合法 JSON。"
node portable/bin/ca.mjs rules --session SESSION_ID --json
node portable/bin/ca.mjs rule-remove --session SESSION_ID --id reply-format
```

搜索先缩小候选，读消息时核对角色、出处和是否有后续更正。归档只接受当前已开启的指定会话。模型可通过 MCP 的 `context_archive_search`、`context_archive_read` 和规则工具完成同样的操作。

对助手说「给本会话加一条硬性规则，以后每次回复只输出合法 JSON」即可发起。也可规定只在做某类任务时严格使用指定格式，或要求验收结论明确区分已确认和待核查的结果。助手会预览适用会话、范围和内容，等你确认后才保存。你可以随时查、改或删。规则只在设置它的会话生效，关闭归档期间停止回填。 [硬性规则与校验](references/hard-rules.md)

支持自动复核的 DSH 会话可在显示最终回复前核对硬性规则。固定格式和字串等明确条件可由程序验证，其他要求由模型结合当前回复复核。小说字数同样由用户为这个会话选择，已有的 `novel-word-count` 可继续使用。 [小说正文校验](references/verified-fiction.md)

手动新增、修改或删除文件、笔记和规则时，先由用户提出请求，助手展示目标、变更内容和影响，再等待用户单独确认后执行。上面的规则写入和删除命令先返回预览。确认后，用同一组参数追加 `--confirm TICKET` 再执行。笔记和其他受支持的操作见 [便携工具说明](portable/README.md#手动文件规则和笔记)。

## 主题画像怎样形成和切换

默认阈值是**同一个已开启会话中五次由宿主确认完成的压缩**。用户消息、其他会话和手工 `compact` 检查点各有自己的记录，只有符合上述条件的压缩计入本会话阈值。

例如，归档的主主题原本是「排查 API 超时」，后来同一会话聊到「北海道冬季交通」。

1. **确认是否写入。** 用户问「北海道冬季交通要提前订哪些车票？」助手继续回答，并询问「把这条写入归档，还是跳过？」用户说「只记录这条」后才保存。随后用户问了第二个有关北海道冬季交通的问题，并再次明确同意写入。
2. **确认主主题。** 默认在连续两条符合检测条件、获准写入且属于同一候选主题的消息后，助手另行询问「把北海道冬季交通设为主要主题，还是保留 API 超时排查？」只有用户明确选择切换，才在同一个目录更新 `profile.json`、`memory.md` 和 `meta.json`。选择保留时，归档继续以 API 超时排查为主。无论怎么选，之前的排查原话和已保存规则都还能查。

dsh-go 面板分别显示「新话题写入」与「主要主题切换」，后者提供「切换为主要主题」和「保留当前主题」。Codex 和 Claude Code 在对话里提示。两个操作也都支持 [CLI 和 MCP](portable/README.md#主题偏移)。

## 回归与压测

测试包括真实 CLI/MCP 进程、模拟宿主钩子、长历史精确查找、规则跨压缩恢复和只读取证。覆盖结果与万轮负载见 [验收报告](TEST-REPORT.md)。

```sh
node portable/test/smoke.mjs
node portable/test/recall.mjs
node portable/test/topics.mjs
node dsh-go-plugin/test/sim-smart.mjs 10000
```

## 开源许可

本项目采用 [MIT License](LICENSE)。任何人均可按许可证条款使用、复制、修改和分发，无需另行向作者申请。再分发时请保留版权声明和许可证全文。

## English summary

Context Continuity is an agent skill and opt-in local archive for long conversations, distributed as `context-compression-check`. It distinguishes confirmed compactions from archive checkpoints, recovers details with traceable message sources, and keeps confirmed hard rules scoped to one chat. It supports Codex, Claude Code, dsh-go, DSH Desktop/Web, and standalone CLI or MCP clients. Off-topic messages require consent before being written. Changing the primary topic in the same session archive requires a separate decision. See the [portable tool guide](portable/README.md), [test report](TEST-REPORT.md), and [MIT license](LICENSE).
