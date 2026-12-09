# dsh-go 适配

此目录中的 `local-context-archive` 和压缩包根目录的 `dsh-go-plugin` 是同一个插件的两个打包位置，选择其中一个安装。

安装后重启引擎，在当前会话的「信息」里打开「存档开关（本会话）」。实时回合尾注显示当前会话的存档状态，也可以在「上下文存档」面板切换或查看。

如需用 CLI 检查状态，使用 `node portable/bin/ca.mjs status --session ID` 并确保 CLI 与 dsh-go 具有同一归档根设置。归档根依次取 `CA_HOME`、`DSH_HOME/context-archive`、`~/.context-archive`。
