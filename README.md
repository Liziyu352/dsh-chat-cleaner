# dsh-chat-cleaner

LLM 驱动的 DeepSeek Harness 会话清理插件：让一个「决策模型」按需读取会话与工作区，然后把一次性问答归档、把放错位置的会话搬走、把作废的工作区合并或删除。

三条安全底线（设计规范）：
1. **任何变更先备份**——每个操作的结果里都带 `cacheRef`，可以在设置页或 `restore_backup` 里一键还原；
2. **delete/merge 两步确认**——第一次调用返回 `confirmToken`，必须带同一 token 再调一次才真正执行（token 有 15 分钟 TTL、一次性、重启即失效）；
3. **省 token 读取**——`search_chats` 只回每会话命中数，`read_chat_history` 强制 grep 或 range 分页，杜绝整段拉取大历史。

## 安装
```bash
dsh plugin --profile <你的profile> add link:/home/liziyu352/deepseek-chat-cleaner
# 安装后重启 DSH 实例生效（CLI 不会热加载插件）
```
要求：Node >= 22.19.0，DSH >= 0.3.0-0 < 0.4.0（在 0.3.0-rc.2 上开发验证）。

## 两种用法

### 1. 设置页面板
打开 设置 → 本插件条目：「会话清理」面板。选 provider/model、选「执行」或「预演」、写指令（有默认），点「开始清理」。过程里的每一步模型思考和工具调用实时滚动，结束后给出带备份引用的中文报告。「预演」模式下所有变更只返回计划；「执行」模式下删除/合并依然走两步确认。

### 2. 直接和主聊天模型说
插件同时把 15 个工具注册进了主聊天模型（带 systemPrompt 指引）。你可以在任意会话里直接说「帮我清理一下会话列表」，主模型会用同一套工具完成清理——纪律（备份/确认/省 token）由实现层保证，与哪个模型调用无关。

## 工具一览

| 工具 | 说明 |
|---|---|
| read_chat_list | 列会话（标题/消息数/大小/最后活跃） |
| read_workspace_list | 列工作区 |
| read_chat_metadata | 单会话元信息（不解压全文） |
| read_chat_history | grep 正则命中 / range 分页 / preview 首尾 |
| search_chats | 全库 grep，只回计数+微样本 |
| chat_stats | 全库统计 + 一次性会话候选（oneOffs） |
| move_chat | 跨工作区移动（先备份） |
| archive_chat / unarchive_chat | 归档/解除归档（可逆） |
| archive_workspace | 整工作区归档（可逆） |
| delete_chat * | 删除会话（两步确认） |
| delete_workspace * | 删工作区（两步确认；force 连成员一起删） |
| merge_workspace * | 合并工作区（两步确认） |
| list_backups / restore_backup | 备份清单 / 一键恢复 |

* = 两步确认。

## 一次性会话判据
`chat_stats.oneOffs` 按 `{消息数<=4, 首末事件跨度<=2小时, 闲置>=3天}` 筛选（lib/textproc.js 的 ONE_OFF_RULE）。这只是给模型的参考候选，不是自动删除名单。

## 备份与恢复
- 位置：`~/.dsh/chat-cleaner/backups/<id>/`，每个备份有 manifest.json（对象清单 + 变更前注册表状态）；
- 覆盖范围：文件级变更（move/delete/merge）备份整个会话目录；注册表级变更（archive 等）备份 workspace.json + 槽位/归档集语义快照；
- 恢复：`restore_backup` 会先把当前状态再备份一次（pre_restore），然后按 manifest 逆向回放；
- 默认永久保留（backupRetentionDays=0），可在设置里改成按天数清理。


## ops-ptc 预设下的工具可见性

profile 若把默认 agent 预设设为 ops-ptc，dsh-ops 的 surface lock 会把所有「没有 v2 目录条目的第三方 host 工具」从模型工具面隐藏（该预设的设计，见 dsh-ops docs/动态工具目录.md）。本插件默认开启 opsCatalog: true：启动时把 15 个工具写成 v2 host 目录（~/.dsh/catalogs/dsh-chat-cleaner.json），并在 ops-ptc.toolIndexFile 未配置时自动指向它。之后模型需要先用 ops_discover_tool 查询「chat-cleaner」选中条目，下一个模型步骤即可调用。

若你已把 toolIndexFile 配置成别的文件，本插件不会抢——请把 catalogs/dsh-chat-cleaner.json 的条目手工并进去。/api/dsh-chat-cleaner/config 的 catalog 字段显示当前状态。

## 已知限制
- 会话文件读取按 DSH v4 JSONL/zstd 格式实现（lib/store.js）。DSH 未来若改格式需要跟进；
- 活会话保护是启发式（live 探测 + 2 分钟 mtime），刚结束的会话可能被跳过——宁可漏杀不可误伤；
- 工作区恢复走语义重放而非裸写 workspace.json（见 docs/hacks.md H1），服务不可用时恢复只能到文件级；
- 本插件绝不触碰 `~/.dsh/openai-gateway/api-key` 等凭据；LLM 调用全部经由 `ctx.llm`（key 由 DSH 凭据服务管理）。

## 开发
见 [CONTRIBUTION.md](CONTRIBUTION.md)；变量/字段索引见 [docs/variables.md](docs/variables.md)；所有 hack 的登记见 [docs/hacks.md](docs/hacks.md)。

## License
MIT © Liziyu352
