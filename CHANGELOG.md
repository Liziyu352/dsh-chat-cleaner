# Changelog

## 0.1.0 (2026-12-21)

首个版本。
- 15 个工具：读取面（list/metadata/history(grep+range)/search/stats）、变更面（move/archive/unarchive/archive_workspace/delete_chat/delete_workspace/merge_workspace）、恢复面（list_backups/restore_backup）；
- 一切变更先备份（~/.dsh/chat-cleaner/backups），delete/merge 二次确认（一次性 TTL token）；
- 基于 ctx.llm.stream 的独立清理代理循环（StreamChunk/ToolResultMessage 官方协议手工组装）；
- 同一工具面双投影：注册进主聊天模型 + 供清理代理循环使用；
- 设置页面板：provider/model 选择、执行/预演、实时步骤流、备份恢复；
- 纯 ESM JS 零构建；运行环境 DSH 0.3.0-rc.2。

设计取舍与 hack 登记见 docs/hacks.md。
