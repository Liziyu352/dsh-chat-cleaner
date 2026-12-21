# 变量/字段索引（供 review 与改造者对照）

## 配置（cordis.patch.yml / 设置页）
| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| provider | string | '' | 清理代理默认 provider；空=宿主默认 |
| model | string | '' | 清理代理默认 model |
| maxTurns | number | 24 | 清理循环最大轮数（夹 1..64） |
| confirmTtlMinutes | number | 15 | 确认 token 有效期（夹 1..120） |
| dryRunDefault | boolean | false | 运行请求未指定 mode 时的默认 |
| backupRetentionDays | number | 0 | 备份保留天数，0=永久 |

## 备份 manifest（~/.dsh/chat-cleaner/backups/<id>/manifest.json）
| 字段 | 说明 |
|---|---|
| id | 目录名 = 时间戳-op-randhex |
| time | 毫秒时间戳 |
| op | archive_chat / move_chat / delete_chat / delete_workspace / merge_workspace / archive_workspace / unarchive_chat / pre_restore / pre_restore_move |
| sessions[] | {sessionId, dir(原目录), project, files[{name,bytes}]} |
| slots[] | 变更前的 {sessionId, workspaceId} 全量快照 |
| archived[] | 变更前的归档集 |
| registrySnapshot | 是否附带了 workspace.json 原样拷贝（审计用） |

## 运行状态（/run GET / runs.state()）
| 字段 | 说明 |
|---|---|
| id/status | running / completed / failed / aborted |
| provider/model/mode | 本次运行参数（mode: execute 或 preview） |
| steps[] | {kind:'assistant',step,text,toolCalls[{id,name,args}],finish,usage} 或 {kind:'tool',step,results[{id,name,ok,summary}]} |
| finalText | 最后一条含文本的模型输出 |
| error | {code,message}（NO_LLM_SERVICE / 流失败码 / LOOP_ERROR） |
| note | maxTurns 截断说明等 |

## 路由（auth=required，一条 path 一条路由按 method 分发）
| path | method | 说明 |
|---|---|---|
| /api/dsh-chat-cleaner/run | POST | 启动 {provider?,model?,instruction?,mode?}；运行中再启=409 |
| /api/dsh-chat-cleaner/run | GET | 无 SSE 头→状态 JSON；带 Accept: text/event-stream→SSE |
| /api/dsh-chat-cleaner/run/stop | POST | 中止当前运行 |
| /api/dsh-chat-cleaner/config | GET | providers+models(60s缓存)+defaults+config+pending+run |
| /api/dsh-chat-cleaner/backups | GET/POST | 列表 / {backupId} 恢复 |
| /api/dsh-chat-cleaner/stats | GET | chatStats() |

## 关键路径与环境
| 名称 | 值 |
|---|---|
| DSH home | $DSH_HOME 非空否则 ~/.dsh（与官方一致） |
| 会话根 | <home>/sessions/<projectKey(cwd)>/<sessionId>/session.v4.jsonl(.zstd) |
| 备份根 | <home>/chat-cleaner/backups |
| 标题投影缓存 | <home>/storages/session_projcache/sessions/<id>.json（变更后删除） |
| 一次性判据 | ONE_OFF_RULE = {maxMessages:4, maxSpanMs:2h, idleMs:3d}（lib/textproc.js） |

## 工具一览（15 个）
read_chat_list, read_workspace_list, read_chat_metadata, read_chat_history(grep/range),
search_chats, chat_stats, move_chat, archive_chat, unarchive_chat, archive_workspace,
delete_chat*, delete_workspace*, merge_workspace*（* = 两步确认）, list_backups, restore_backup
