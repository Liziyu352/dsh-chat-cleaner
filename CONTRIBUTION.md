# CONTRIBUTION（面向改造者）

用户向的说明在 README.md，这份只讲「代码怎么长出来的、去哪改」。

## 架构（数据流）
```
设置页(client.js) ──HTTP──▶ routes.js ──▶ agent.js(清理循环) ──▶ tools.js(specs)
主聊天模型 ──ctx.tools──▶ tools.js(specs) ──────────────────┘
tools.js ──▶ store.js(读) / textproc.js(聚合) / mutate.js(写) ──▶ cache.js(备份) + ctx.workspaceRegistry
```
- store.js：会话文件只读层。projectKey 与多帧 zstd 是官方契约的移植（出处见文件头）；
- mutate.js：所有写操作。顺序是「备份→闸门→服务调用/文件变更→清投影缓存」；
- agent.js：ctx.llm.stream 的手工 tool-calling 循环（块组装以 block-end 为准、tool-call-delta 兜底）；
- tools.js：一份 spec 双投影（注册表纯对象 / LLM ToolSchema），execute 共享；
- index.js：Cordis apply，三处可选注入（tools/webServer/systemPrompt），全部可释放。

## 本地测试（不需要 DSH 宿主）
```bash
npm test        # 即 node test/run.mjs
npm run check   # node --check 全部源文件
```
pipeline 测试用假的 workspaceRegistry + 临时 DSH_HOME（process.env.DSH_HOME 指向 tmp），
不碰真实 ~/.dsh。注意 mutate 的 now 注入到未来 10 分钟，否则 activeGate 的 mtime 启发式
会把刚生成的测试会话判成活跃。

## 真机联调
```bash
# 隔离 home 起测试实例（绝不直接在生产 3080 上调）
DSH_HOME=/tmp/dsh-cleaner-test dsh --profile web --port 3091 --no-open
```
接口手工验证：
```bash
curl -s localhost:3091/api/dsh-chat-cleaner/config | jq .providers
curl -s localhost:3091/api/dsh-chat-cleaner/stats | jq .oneOffs
```

## 依据清单（改行为前先读）
- engines.dsh 判定：packages/boot/app-boot/src/plugin-compatibility.ts:51-60,77-80（semver includePrerelease）
- 路由重复抛错：packages/host/webserver/src/index.ts:522-524
- client bundle id 契约：packages/client/modules/src/client/system.ts:587
- projectKey：packages/session/session-persistence-jsonl/src/format.ts:228-248
- 头/事件结构：packages/session/session-format/src/types.ts:16-34
- WorkspaceRegistry 方法面：packages/workspace/workspace/src/index.ts:341-656
- StreamChunk：packages/llm/llm/src/types.ts:496-515；ToolResultMessage：packages/llm/llm/src/message.ts:198-215,313-330
- 注册表槽位按头 cwd 自愈：packages/workspace/workspace/src/entity.ts:110-112 与 index.ts:826-863
