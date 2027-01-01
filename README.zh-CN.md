# PromptHub

把你发给本机 AI 编码工具的用户指令收集起来，在 Obsidian 中按平台、项目和会话整理，方便搜索和复用。

[English documentation](README.md) · [隐私说明](PRIVACY.md) · [参与开发](CONTRIBUTING.md) · [MIT 许可证](LICENSE)

## 功能截图

在侧边栏按 AI 工具筛选已收录的指令。

![PromptHub 侧边栏平台筛选](pics/platform-filter.png)

鼠标移到标题指示线，即可展开当前笔记的大纲。

![PromptHub 标题悬浮大纲](pics/heading-outline.png)

截图已裁剪并遮盖本机路径、会话标识及无关项目名称。

## 0.10.4：标题随宽度自动省略

生成笔记采用「标题 + 斜体日期 + 同文代码块」。Markdown 保留清理后的完整标题，不再固定截取 24 字。阅读视图和实时预览会按实际窗格宽度显示一行，超出部分显示省略号；悬停查看完整标题。光标进入标题行时恢复换行，源码模式正常显示全文。普通笔记与原文代码块不受影响。更新插件后，请手动同步一次，以更新已有生成笔记的标题和专用样式标记。

## 功能

- 支持 Codex、Claude Code、Antigravity、Cursor、WorkBuddy 和 opencode。
- 侧边栏按项目、会话浏览，也可切换最近指令列表。
- 搜索指令、复制内容或插入当前笔记。
- 可选：每个会话生成一篇 Markdown 镜像笔记。
- 增量同步、实时同步与后台解析。
- 来源会话消失后仍保留已收录资产；清理必须明确确认。
- 默认开启常见凭据的尽力脱敏。
- 可选的当前笔记大纲，支持弹出窗口。

项目和会话默认收起。点击、Enter 或空格可以展开；会话菜单支持菜单键与 Shift+F10。

## 运行要求与平台状态

插件仅支持桌面端。它需要通过 Node.js 读取 Vault 外的本地文件，移动端不支持。

manifest 声明最低 Obsidian 1.7.2。macOS Apple Silicon 上使用当前 Electron 安装器，测试过官方 1.7.7 和 1.15.1 应用包，不等同于完整测试了 1.7.2 安装器。维护者已反馈 Windows 实测未发现问题；Linux、Intel Mac 尚未完成真实 Obsidian 验收。另有跨平台 fixture 测试。

## 数据来源

| 工具 | 默认数据目录 | 可识别的环境配置 |
| --- | --- | --- |
| Codex | `~/.codex` | `CODEX_HOME` |
| Claude Code | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Antigravity | `~/.gemini/antigravity` | 手动指定目录 |
| Cursor | `~/.cursor` | 手动指定目录 |
| WorkBuddy | `~/.workbuddy-ai`，兼容旧目录 `~/.workbuddy` | 手动指定目录 |
| opencode | `~/.local/share/opencode` | `XDG_DATA_HOME/opencode` |

设置中的手动目录优先于环境变量和默认值。桌面应用可能不会继承终端环境变量，必要时请手动指定。禁用来源、目录暂时不可用或读取失败，不会因此删除已收录资产。

## 安装

社区目录上架是单独的流程。在目录可用之前，可以手动安装：

1. 从本仓库 Releases 页面下载插件 ZIP，或自行构建。
2. 将其中的 `prompthub` 文件夹放入 `<Vault>/<配置目录>/plugins/`。
3. 在“设置 → 第三方插件”中启用 PromptHub。
4. 检查需要启用的数据源和隐私设置，打开侧边栏并同步。

通常配置目录为 `.obsidian`。插件文件夹必须叫 `prompthub`，与 manifest ID 一致。

社区安装需要 `main.js`、`manifest.json` 和 `styles.css`。解析 worker 已内嵌于 main.js，运行时不会下载脚本或安装依赖。构建包额外保留用于诊断的 parse-worker.js 和许可证；独立 worker 的构建位置为 `dist/parse-worker.js`。

## 使用与数据保留

按需开启来源，使用侧边栏或命令面板同步。实时同步会监听所选目录并合并短时间内的多次变化。每个来源都可覆盖默认目录。

索引用于保存指令资产。可选的 Markdown 镜像在 Vault 内为每个会话生成一篇笔记，适合检索和链接。同步可能重写生成笔记的正文，个人批注请保存在其他笔记中。

删除 Agent 中的会话只会将已收录会话标记为失效。重建会保留已有指令与笔记映射，再重新扫描来源。明确清理时会要求确认、保存索引备份，并遵循 Obsidian 的删除偏好；失败写入会保留供后续重试。

## 隐私

Agent 的历史文件位于 Vault 外，因此插件会只读访问配置的数据目录。插件只收录用户指令，同时读取归组元数据；部分格式需要遍历未被保留为指令的其他记录。不会修改或删除原始 Agent 会话。

插件无网络请求、无遥测，也不执行 Agent 指令。显示来源位置是用户主动触发的系统文件管理器操作。

索引、备份和生成笔记均为明文，Vault 同步或备份可能把它们复制到其他设备或服务。脱敏只能识别部分常见凭据，不能保证去除所有敏感内容。源定位字段保留原值，包括路径与会话 ID，以保证后续同步仍能找到来源；它们可能暴露用户名或目录名。分享前请检查实际内容，详见 [PRIVACY.md](PRIVACY.md)。

## 资源限制

- JSONL 单行上限 8 MiB。异常或未完成的候选记录会显式失败，并保留旧游标供重试。
- SQLite 按页只读；页缓存上限 8 MiB，单条记录上限 16 MiB。WAL 映射及单表遍历分别最多 131,072 项；超限报错，不静默截断。
- 默认源文件上限为 1,024 MB。这不是峰值内存保证，已收录正文、索引和解码内容仍占用内存。
- 数据库读取中发生变化时放弃本次结果，成功或失败都会关闭文件句柄。
- 输出路径必须位于 Vault 内。指向 Vault 外的符号链接会被拒绝；内部链接受支持。此校验不构成对其他本机进程并发改动文件系统的原子隔离。

## 开发与测试

使用 Node.js 22 和锁文件安装依赖；打包需要 `zip`、`unzip`。已验证 npm 10 和 npm 11 的干净安装。

```sh
npm ci --ignore-scripts
npm run typecheck
npm run lint
npm test
npm run package
```

`npm test` 默认执行合成 fixture 和公开资料检查，不主动扫描真实 Agent 历史。测试中的路径、凭据和指令是合成样例。

真实数据测试需要明确开启，会读取本地历史并可能打印私人内容，不要把日志提交到公开 issue：

```sh
PROMPTHUB_TEST_REAL_DATA=1 npm run test:real
```

PowerShell 先设置 `$env:PROMPTHUB_TEST_REAL_DATA='1'`。需要读取已有 PromptHub 索引的测试，还需通过 `PROMPTHUB_TEST_INDEX` 明确指定文件。单独运行旧解析测试命令也可能访问本机数据，请先阅读对应源码。

构建产物位于 `release/prompthub/` 和 `release/prompthub-0.10.2.zip`，不会自动发布到 GitHub。发布步骤见 [docs/RELEASING.md](docs/RELEASING.md)。

在新版 ESLint 和旧审核工具之间切换时，先运行 `npm run review:prepare` 清理不兼容的生成缓存；不会关闭检查规则。本地工具通过不等于社区目录保证批准上架。

## 许可证

MIT，Copyright © 2026 Neo。第三方许可证见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)，相应声明也保留在发布 JavaScript 中。

## 支持作者

如果您觉得这个插件对您的学习有所帮助，欢迎请作者喝杯咖啡！

PromptHub 免费使用，赞赏完全自愿，不影响任何功能。

<p align="center">
  <img src="pics/IMG_3614.JPG" alt="微信赞赏码" width="280">
</p>
