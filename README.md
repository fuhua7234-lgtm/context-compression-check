# Context Compression Check

检查 AI 对话的上下文压缩情况，并按会话在本地保留可核对的记录。适用于长时间运行的编码、调研和协作任务。

对话压缩后，早期目标、硬约束和未完成事项可能只剩下摘要。这个 Skill 先检查宿主提供的压缩证据，再按需定位归档中的消息出处。接入归档适配器后，可以为指定会话保留收到的文本和事件，在压缩后找回相关内容。

## 它能做什么

- **确认压缩情况。** 分开报告宿主确认的压缩轮次、当前压缩块数和手工检查点。缺少证据时，说明哪些问题暂时无法核实。
- **按会话保留本地资料。** 会话默认关闭。开启后记录新收到的事件，关闭即停止写入和摘要注入。归档查询使用明确的会话 ID。
- **恢复关键细节。** 在归档文本中按消息编号、关键词或路径定位原话，区分原文、摘要和无法核实的内容。
- **在长会话中继续工作。** 默认累计五次已确认压缩后生成主题画像，摘要保留可定位的历史出处。实际覆盖范围取决于宿主提供的事件和内容。

## 安装与使用

从 [GitHub Releases](https://github.com/fuhua7234-lgtm/context-compression-check/releases) 下载 ZIP，或使用 Git 克隆仓库。

```sh
git clone https://github.com/fuhua7234-lgtm/context-compression-check.git
cd context-compression-check
```

### 只使用 Skill 检查对话

将完整的 `context-compression-check` 目录放进助手支持的 Skills 目录，保留 [SKILL.md](SKILL.md) 及其引用文件。Codex 的用户级目录为 `~/.agents/skills/`，Claude Code 的用户级目录为 `~/.claude/skills/`。项目级路径分别为 `.agents/skills/` 与 `.claude/skills/`。

启动新会话后，可以请求「帮我确认这个会话压缩过几次，找回最早关于交付范围的要求」。助手会根据当前宿主和本地归档实际提供的证据作答。

### 开启本地归档

归档工具需要 **Node.js 20 或更高版本**，无第三方运行时依赖。

| 平台 | 接入方式 |
|---|---|
| Codex | [合并生命周期钩子配置](portable/adapters/codex/README.md) |
| Claude Code | [合并 Claude Code 设置示例](portable/adapters/claude-code/README.md) |
| dsh-go | [安装插件，在当前会话开启归档](portable/adapters/dsh-go/README.md) |
| DSH Desktop / Web | [安装 Cordis 适配器](portable/adapters/dsh/README.md) |
| 其他助手或脚本 | [使用 MCP 或 CLI](portable/README.md) |

在仓库根目录运行下面的命令，把 `SESSION_ID` 替换为宿主提供的实际会话 ID。用 `demo-chat` 可以测试全新的独立会话。

```sh
node portable/bin/ca.mjs on --session SESSION_ID
node portable/bin/ca.mjs status --session SESSION_ID --json
node portable/bin/ca.mjs digest --session SESSION_ID
node portable/bin/ca.mjs off --session SESSION_ID
```

自动写入需要先为宿主配置适配器。MCP 服务入口是 `node portable/bin/mcp.mjs`。同一宿主的钩子、CLI 与 MCP 应使用同一归档目录。设置方法、会话隔离和限制见 [包说明](README-PACKAGE.md)。

## 回归与压测

Windows 和 Ubuntu WSL 2 上各通过 16 项回归。模拟 10,000 次确认压缩，共处理 30,000 个宿主事件，重启后的计数仍为 10,000，测试归档约为 4.24 MiB。测试使用合成事件、模拟宿主回调和实际 CLI/MCP 进程。磁盘和内存数据见 [验收报告](TEST-REPORT.md)。

```sh
node portable/test/smoke.mjs
node dsh-go-plugin/test/sim-smart.mjs 10000
```

## 开源许可

本项目采用 [MIT License](LICENSE)。任何人均可按许可证条款使用、复制、修改和分发，无需另行向作者申请。再分发时请保留版权声明和许可证全文。

## English summary

Context Compression Check is an agent skill and opt-in local archive for long conversations. It distinguishes confirmed compactions from archive checkpoints and recovers details with traceable message sources. It supports Codex, Claude Code, dsh-go, DSH Desktop/Web, and standalone CLI or MCP clients. See the [portable tool guide](portable/README.md), [test report](TEST-REPORT.md), and [MIT license](LICENSE).
