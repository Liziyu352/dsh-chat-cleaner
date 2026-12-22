# HACKS

本文件记录所有 hack：原因、代价、被否决的替代方案（用户审计规范要求）。

## H1 注册表恢复走语义重放，不裸写 workspace.json
- 位置：lib/mutate.js `restoreBackup`。
- 做了什么：restore 只重放 attach/detach/archive/unarchive 这些服务方法，
  不把备份里的 workspace.json 原样写回。
- 为什么：workspace.json 是 storage domain 服务（写队列 + pendingMutation
  崩溃标记）的持久化文件，绕过服务裸写会和服务竞争、绕过 zod 校验。
- 代价：服务不可用时恢复只能恢复文件、不能恢复槽位（结果里会写明失败步骤）。
- 被否决：直接写文件（会坏），或者完全不做注册表恢复（归档状态回不来）。

## H2 env 经 globalThis.__chatCleanerEnv 传给工具投影
- 位置：lib/index.js `apply` + lib/tools.js `toRegistryDefinition/executeSpec`。
- 做了什么：注册表工具对象在执行时从 globalThis 取 env，而不是闭包捕获。
- 为什么：createToolSpecs(env) 的返回值在 index.js 里构建，但注册表定义
  与 LLM schema 都要引用同一份 spec；闭包本可以做，但 spec 列表同时被
  agent.js（独立模块）消费，经参数传递会多一层穿透。globalThis 桥最短。
- 代价：同进程多实例（测试并发加载两次插件）会互相覆盖 env。
- 被否决：把 env 塞进每个 spec（对象会带 ctx 到处飞，序列化/审计不便）。

## H3 活会话闸门是启发式（sessions 服务探测 + 2 分钟 mtime）
- 位置：lib/mutate.js `activeGate`。
- 为什么：DSH 没有面向冷操作的「会话是否活跃」查询面；清理器的目标
  对象几乎全是冷会话，两级探测都通过才动手，且一切可从备份恢复。
- 代价：极端情况下（2 分钟内刚结束的会话）会被误判为活跃而跳过——
  这是宁可漏杀不可误伤的选择。
- 被否决：读 /proc/locks 匹配 flock inode（脆弱且跨平台性差）。

## H4 会话文件自研读取层，不复用 dsh-session-manager 内部模块
- 位置：lib/store.js 文件头。
- 为什么：那是第三方插件，卸载/升级会让本插件崩；官方契约（format.ts
  的 projectKey、zstd 帧布局）是稳定的，自研 ~150 行依赖最小。
- 代价：DSH 未来改 v4 格式时要手动跟进（会在 README 的限制一节说明）。

## H5 restore 移动回滚时直接 renameSync 当前目录
- 位置：lib/mutate.js `restoreBackup` 移动回滚分支。
- 为什么：移动不是删除，原目录只是换了位置；rename 回原 slug 是无损的。
- 代价：目标已存在同名目录时会抛错（正常情况不可能，因为 sessionId
  全局唯一性在 resolveSession 已保证）。

## H6 插件启动时自动配置 dsh-ops 的 ops-ptc.toolIndexFile
- 位置：lib/ops-catalog.js ensureOpsCatalog + lib/index.js apply()。
- 做了什么：写自己的目录文件（catalogs/dsh-chat-cleaner.json），并仅在 dsh-ops 的 toolIndexFile 未配置时用 settings.update('dsh-ops', …) 指向它。
- 为什么：ops-ptc 预设的 surface lock 会隐藏无目录条目的第三方 host 工具，目录条目是文档明说的唯一重新可达通道；settings.update 正是 dsh-ops 官方向导（wizard-actions.js configureRow）使用的同一公开机制，且只在「未配置」时写入。
- 代价：动到另一个插件的配置命名空间；已配置成别的文件时绝不抢占，只提示合并。
- 被否决：让用户手改 YAML（违背「装好即用」）；把工具改挂成 /api 端点绕过工具面（绕开宿主权限边界，诊断报告明确不建议）。
