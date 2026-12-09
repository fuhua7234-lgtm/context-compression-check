# 上下文压缩检查与会话存档

便携工具 0.4.0，dsh-go 插件 0.2.6。需要 Node.js 20 或更高版本，无第三方运行时依赖。

## 使用方式

| 宿主 | 自动记录 | 读取摘要 | 接入说明 |
|---|---|---|---|
| dsh-go | 已开启会话的宿主事件 | 会话上下文、存档面板 | [插件接入](portable/adapters/dsh-go/README.md) |
| DSH Desktop / Web | 已开启会话的宿主事件 | 会话上下文 | [Cordis 适配器](portable/adapters/dsh/README.md) |
| Codex | 支持生命周期钩子的版本 | 压缩后 SessionStart 或 MCP | [Codex 适配器](portable/adapters/codex/README.md) |
| Claude Code | 支持生命周期钩子的版本 | 压缩后 SessionStart 或 MCP | [Claude Code 适配器](portable/adapters/claude-code/README.md) |
| 其他 MCP 客户端或脚本 | 显式工具调用 | MCP 或 CLI | [通用协议](portable/adapters/generic/PROTOCOL.md) |

`SKILL.md` 可以独立用作诊断入口。会话自动写入需要接入相应适配器并为当前会话开启归档。

## 会话、存储和计数

- 新会话及未明确开启的会话默认关闭。dsh-go 在「会话信息」切换，CLI 和 MCP 使用准确会话 ID。状态查询不启用会话。
- 归档根目录按 `CA_HOME`、`DSH_HOME/context-archive`、用户主目录下的 `.context-archive` 依次解析。各适配器应使用同一根目录。每个完整会话 ID 使用独立目录。
- 重新开启只记录启用后的新事件。中断期间缺少的内容，以宿主能提供的原始记录为准。旧版扁平目录原地保留，由用户单独核对归属。新版不会自动把旧目录内容并入新归档。
- `journal.md` 与保留的分卷用于查阅归档记录，`meta.json` 记录会话标识、事件和计数，`profile.json` 与 `memory.md` 提供有来源的摘要。日志可保存适配器提供且经规则脱敏的文本。图像和适配器未提供的工具输出需回到原宿主核对。
- 默认第 5 次**确认完成**的压缩生成画像。手工 `compact` 是检查点，和宿主确认的压缩分开计数。MCP 和 CLI 查询只反馈归档观察到的记录。

## 回归与压测

```sh
node portable/test/smoke.mjs
node dsh-go-plugin/test/sim-smart.mjs 10000
```

脚本使用独立临时归档目录、合成事件和模拟宿主回调。验证结果及磁盘、内存口径见 [TEST-REPORT.md](TEST-REPORT.md)。
