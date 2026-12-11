# Privacy

PromptHub reads local AI-tool histories outside the vault to collect user prompts and grouping metadata. Source files are opened read-only. The plugin never modifies or deletes original Agent histories and does not execute their contents.

The plugin does not make network requests or send telemetry. It does not require a PromptHub account. An explicit reveal-source action opens the operating system's file manager.

Collected prompts, metadata, indexes, backups and generated notes are stored locally in plaintext. Vault synchronization, filesystem backups and other installed plugins may access or copy them according to your configuration.

Credential redaction is enabled by default and is best effort. It covers recognized patterns in prompts and display labels; it is not a guarantee of anonymization. Exact source paths and session IDs remain available in the index for source lookup. Paths may identify users, projects or directories.

Source removal does not automatically erase collected assets. Explicit cleanup requires confirmation; index backups can retain older records. Before publishing notes, indexes, screenshots or logs, review them for sensitive information.

Repository tests use synthetic fixtures by default. Optional real-data tests require consent and can print private content. Never publish those logs without manual review.

## 中文说明

PromptHub 只读访问 Vault 外的本地 AI 历史，收录用户指令并读取归组元数据，不改写或删除 Agent 原始会话，也不执行会话内容。

插件不发起网络请求、不发送遥测、无需 PromptHub 账号。打开来源位置是用户主动触发的文件管理器操作。

收录内容、路径、索引、备份和生成笔记都是明文；Vault 同步、系统备份或其他插件可能根据你的配置访问或复制它们。

默认脱敏只覆盖可识别的常见模式，不保证匿名化。用于查找来源的路径和会话 ID 会保留，因此仍可能识别用户、目录或项目。来源被删除不会自动清除资产，清理需确认，备份也可能保留旧记录。

仓库默认测试使用合成数据。可选真实数据测试可能打印私人内容；分享笔记、索引、截图或日志之前，请自行检查。
