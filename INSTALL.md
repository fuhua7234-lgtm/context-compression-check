# 安装「对话续航」

可以把下面的提示词发给能访问终端和本地文件的 Codex 或 Claude Code。预设是用户级安装，支持当前项目单独安装。

## 复制给 AI 的安装提示词

```text
请帮我安装「对话续航 · Context Continuity」。
仓库是 https://github.com/fuhua7234-lgtm/context-compression-check
发行版在 https://github.com/fuhua7234-lgtm/context-compression-check/releases/latest

先识别当前客户端、系统和安装范围。默认安装给当前用户。
下载 GitHub Release 的正式 ZIP 和同名 .sha256 文件，核对 SHA-256 后再解压。
把包含 SKILL.md、references/ 和 portable/ 的完整 context-compression-check 目录复制到 Skill 目录。Codex 用 ~/.agents/skills/，Claude Code 用 ~/.claude/skills/。如果我指定仅当前项目，使用项目下的 .agents/skills/ 或 .claude/skills/。
这次默认只安装 Skill。如果目录已有旧版，先核对版本并备份其中的本地改动。安装后告诉我目录、版本、怎么调用，以及是否要开个新会话才能找到它。

只有我明确选择开启自动归档时，才检查 Node.js 20 或以上，按当前客户端在仓库里的适配说明合并生命周期钩子和 MCP 配置，保留已有配置，并让两个入口使用同一归档目录。Codex 如果要求信任钩子，请告诉我到哪里审核。归档只为我指定的会话开启。请从宿主核对真实会话 ID，用独立会话和合成消息验证。
```

## 不用 AI 也可以安装

1. 在 [GitHub Releases](https://github.com/fuhua7234-lgtm/context-compression-check/releases/latest) 下载正式发布的 ZIP 和 SHA-256 文件。核对后解压，保留整个 `context-compression-check` 目录。
2. Codex 用户将该目录复制到 `~/.agents/skills/`，Claude Code 用户复制到 `~/.claude/skills/`。项目级目录分别为项目里的 `.agents/skills/` 和 `.claude/skills/`。
3. 在新会话里调用 Skill。Codex 可以输入 `$context-compression-check`，Claude Code 可以输入 `/context-compression-check`。也可以直接用自然语言要求核对会话压缩或找回早期要求。

要让新消息自动归档，先配置对应客户端的适配器，再为指定会话启用。 [Codex 接入](portable/adapters/codex/README.md) · [Claude Code 接入](portable/adapters/claude-code/README.md) · [其他宿主与使用方法](README.md#开启暂停和恢复本地归档)
