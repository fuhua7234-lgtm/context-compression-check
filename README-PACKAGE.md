# 对话续航 · Context Continuity

面向编码、调研和多轮协作的本地会话归档与恢复工具。便携工具 0.6.3，dsh-go 插件 0.2.10。需要 Node.js 20 或更高版本，无第三方运行时依赖。

## 使用方式

| 宿主 | 自动记录 | 读取摘要 | 接入说明 |
|---|---|---|---|
| dsh-go | 已开启会话的宿主事件 | 会话上下文、存档面板 | [插件接入](portable/adapters/dsh-go/README.md) |
| DSH Desktop / Web | 已开启会话的宿主事件 | 会话上下文 | [Cordis 适配器](portable/adapters/dsh/README.md) |
| Codex | 支持生命周期钩子的版本 | 提示提交时的规则和待确认提醒，压缩后摘要，MCP | [Codex 适配器](portable/adapters/codex/README.md) |
| Claude Code | 支持生命周期钩子的版本 | 提示提交时的规则和待确认提醒，压缩后摘要，MCP | [Claude Code 适配器](portable/adapters/claude-code/README.md) |
| 其他 MCP 客户端或脚本 | 显式工具调用 | MCP 或 CLI | [通用协议](portable/adapters/generic/PROTOCOL.md) |

Codex 与 Claude Code 的完整安装一次配置好 Skill、本地 MCP 和生命周期钩子。启用指定会话后，归档会保存接下来收到的事件。需要安装时，复制 [AI 安装提示词](INSTALL.md#复制给-ai-的安装提示词)。首次开启与暂停、重新开启和查回原文见 [快速使用](README.md#安装与使用)。

## 会话、存储和计数

- 新会话及未明确开启的会话默认关闭。dsh-go 在「信息 → 查看本会话存档」查看状态，并在面板内主动开启或关闭，CLI 和 MCP 使用准确会话 ID。状态查询不启用会话。
- 归档根目录按 `CA_HOME`、`DSH_HOME/context-archive`、用户主目录下的 `.context-archive` 依次解析。各适配器应使用同一根目录。每个完整会话 ID 使用独立目录。
- 重新开启只记录启用后的新事件。中断期间缺少的内容，以宿主能提供的原始记录为准。旧版扁平目录原地保留，由用户单独核对归属。新版不会自动把旧目录内容并入新归档。
- `journal.md` 和保留的分卷用于查阅归档日志，`records.jsonl` 提供可按消息编号查询的正文。`rules.json` 记录显式保存的会话规则，规则显示在 `memory.md` 和回填摘要顶部。`notes.json` 保存通过受支持的笔记工具管理的条目。`meta.json` 记录会话标识、事件和计数。日志可保存适配器提供且经规则脱敏的文本。图像和适配器未提供的工具输出需回到原宿主核对。
- DSH 的自动回填以最近一次确认压缩为界更新历史参考。普通对话的新记录仍可按需查回。关闭后，DSH 已经接收的历史参考由宿主继续按其上下文规则管理。
- 默认在同一个已开启会话内，第五次宿主确认完成的压缩生成主题画像。消息、其他会话及手工 `compact` 检查点分别记录。MCP 和 CLI 查询只反馈归档观察到的记录。
- 已开启的会话自动归档当前主题。第一条符合检测条件的偏移消息先暂停写入，由用户明确选择写入或跳过。默认连续两条获准写入、符合检测条件且属于同一候选主题的偏移用户消息，才会触发另一次主主题确认。两项确认各自独立。
- 用户明确选择切换主主题后，在同一目录更新 `profile.json`、`memory.md` 和 `meta.json`。后续压缩围绕新的主主题刷新。保留选择则沿用原主题。历史日志、消息记录和已保存的会话规则继续可查。
- 手动新增、修改或删除归档中的文件、笔记或规则由用户发起。规则和笔记工具会返回带确认票据的预览。助手展示目标及影响，取得单独明确确认后再提交同一操作。归档已有数据保持原处，只有用户明确请求并确认受支持的删除才会移除相应内容。

## 回归与压测

```sh
node portable/test/smoke.mjs
node portable/test/recall.mjs
node portable/test/topics.mjs
node dsh-go-plugin/test/sim-smart.mjs 10000
```

脚本使用独立临时归档目录、合成事件和模拟宿主回调。验证结果及磁盘、内存口径见 [TEST-REPORT.md](TEST-REPORT.md)。
