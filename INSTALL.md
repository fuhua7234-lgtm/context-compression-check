# 完整安装「对话续航」

一个发行版 ZIP 包含 Skill、本地 MCP 和自动归档需要的宿主钩子。默认按下文把它们一次配好。Skill 负责指导助手查原话、恢复决定和管理规则。MCP 提供实际的归档、查询和确认工具。钩子负责在宿主收到消息或完成压缩时触发归档。

手机 DSH 用户按 [dsh-go 安装和使用说明](portable/adapters/dsh-go/README.md) 操作。已经在聊天里看到存档入口时，可以先打开面板查看状态。

## 复制给 AI 的安装提示词

把这段提示词发给能访问本机终端和文件的 Codex 或 Claude Code。

```text
请完整安装「对话续航 · Context Continuity」，一次配置好 Skill、本地 MCP 和自动归档钩子。
仓库：https://github.com/fuhua7234-lgtm/context-compression-check
发行版：https://github.com/fuhua7234-lgtm/context-compression-check/releases/latest

1. 识别我目前使用的是 Codex 还是 Claude Code，以及本机系统。下载最新稳定版 ZIP 和同名 .sha256 文件，核对 SHA-256 后解压。检查 Node.js 版本，低于 20 或缺少时安装受支持的 Node.js 20 或以上版本。
2. 把完整的 context-compression-check 目录安装到当前客户端的用户级 Skill 目录。Codex 用 ~/.agents/skills/，Claude Code 用 ~/.claude/skills/。保留 SKILL.md、references/、portable/ 和包内相对路径。遇到现有版本时，先备份本地改动再升级。
3. 根据发行包 portable/adapters/ 下对应客户端的说明，把 MCP 和全部生命周期钩子合并到已有配置。MCP 使用 stdio，命令为 node，参数为安装目录下 portable/bin/mcp.mjs 的绝对路径。钩子也用安装后的绝对路径，避免重复注册。钩子、MCP 和 CLI 使用同一个归档根。
4. 检查 Skill 是否已被识别、MCP 能否列出工具、钩子是否已注册。Codex 如果需要我亲自信任钩子，请指出审核入口和待确认项目。使用独立会话和合成消息测试开启、写入、查回、关闭四步。
5. 报告已安装版本、Skill 路径、MCP 状态和钩子状态。保留所有现有会话的归档开关设置。以后由我选择要开启归档的会话。
```

## 手动完整安装

1. 在 [GitHub Releases](https://github.com/fuhua7234-lgtm/context-compression-check/releases/latest) 下载正式 ZIP 和同名 `.sha256`。核对 SHA-256 后解压，检查 `node --version` 为 20 或以上。
2. 将整个 `context-compression-check` 目录放进本机的用户级 Skill 目录。Codex 使用 `~/.agents/skills/`，Claude Code 使用 `~/.claude/skills/`。保持目录位置稳定，供钩子和 MCP 使用绝对路径。
3. 按宿主说明一起配置 MCP 和钩子。打开客户端核对 MCP 工具是否可用。Codex 的新钩子需经客户端审核信任后运行。 [Codex 配置](portable/adapters/codex/README.md) · [Claude Code 配置](portable/adapters/claude-code/README.md)
4. 用一个独立测试会话验证。核对实际会话 ID，启用本地归档，发送一条合成消息，用 MCP 查回，再关闭该测试会话。 [开始使用归档](README.md#开启暂停和恢复本地归档)

仅在特定项目使用时，Codex 将 Skill 放在项目的 `.agents/skills/`，在可信项目的 `.codex/config.toml` 配置钩子和 MCP。Claude Code 将 Skill 放在项目的 `.claude/skills/`，钩子放入 `.claude/settings.json`，MCP 注册命令使用 `--scope project`。

## 安装后怎么用

Codex 输入 `$context-compression-check`，Claude Code 输入 `/context-compression-check`。需要记录当前会话时，说「开启当前会话的本地归档」。之后可以说「找出我最早说的交付要求，给出原话和消息编号」或「暂停当前会话的本地归档」。 [使用说明](README.md)
