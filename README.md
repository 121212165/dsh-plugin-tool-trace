# dsh-plugin-tool-trace

> 🧩 **dsh 插件家族**（22 件）：总目录 **[dsh-plugin-family](https://github.com/121212165/dsh-plugin-family)** ｜ 明星插件：**[ide-hub](https://github.com/121212165/dsh-plugin-ide-hub)** 跨 IDE 统一管理 · **[task-forge](https://github.com/121212165/dsh-plugin-task-forge)** 跨窗口无损交接 · **[quota](https://github.com/121212165/dsh-plugin-quota)** 实时用量仪表


**EN** · Per-tool-call telemetry: duration plus argument and result sizes appended to monthly JSONL, with `/tools-stats` ranking the slowest tools. Keys off the same rootCallId/callId pairing that price-aware verified. · 17 `node --test` green · result size is exact when content is a string and a serialized estimate otherwise · live-mounted on `@deepseek-ai/dsh@0.2.2-rc.1`.

DeepSeek Harness (dsh) 插件：工具调用追踪。每次工具调用记录耗时、参数量与结果量（**只记大小，不记内容**），按月 JSONL 落盘，`/tools-stats` 出慢工具排行榜。transcript 回答"说了什么"，本插件回答"做了什么、慢在哪"。

## 功能

- **`/tools-stats`**：按累计耗时排序，展示调用次数、累计/平均/最慢耗时、平均结果量、错误计数；不接受额外参数。
- **零模型可见面**：追踪只写文件不进上下文，是给人看的透视镜。
- **容错**：崩溃留下的半行、非有限/负数大小字段和名为 `tool-trace-YYYY-MM.jsonl` 的目录条目会被跳过并计数；`dataDir` 不是目录时返回可读错误而不是原始异常；参数含循环引用等无法序列化时仍放行工具调用（参数量记 0）；调用中途死掉只有开始没有结束，聚合自然忽略。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `~/.dsh/tool-trace` | JSONL 目录 |
| `captureArgsSize` | `true` | 记录参数 JSON 长度 |

## 安装

三步，实测于 `@deepseek-ai/dsh@0.2.2-rc.1` 隔离 profile（本地包挂载 + `cordis.patch.yml`；旧版 `0.1.7-alpha.1` 的安装说明保留在 git 历史）：

```sh
# ① 装进 profile：dsh plugin 把参数原样转发给 pnpm，git 包会自动跑 prepare 构建 lib/
dsh plugin --profile web add github:121212165/dsh-plugin-tool-trace
```

② 把本仓库根目录 `cordis.patch.yml` 的内容**并进** `$DSH_HOME/profiles/web/cordis.patch.yml`。
该文件默认是 `[]`，所以要么整份替换，要么把 insert 条目并进同一个数组；**不要直接追加**——
追加会形成两个 YAML 文档，启动即报
`failed to parse overlay ... end of the stream or a document separator is expected`（本机实测踩过）。

③ 重启 dsh。配置层与 client 半都要重启才生效（客户端按 boot 时算出的内容 rev 下发，硬刷新浏览器没用）。

自检挂载：`dsh --profile web --dump-config | grep dsh-plugin-tool-trace`，应看到该条目。
## 验证状态

- 聚合/渲染/存储为纯函数，17 个 `node --test` 全绿（含 6 个本轮新增回归：`~foo` 不展开、`dataDir` 为普通文件、目录条目跳过、非有限/负数大小拒绝、不可序列化参数不阻断、`/tools-stats foo` 拒绝）。
- `tools/pre-execute`/`tools/post-execute` 与 price-aware 已验证的调用键控（rootCallId/callId）一致。
- 已在运行中的 `@deepseek-ai/dsh@0.2.2-rc.1` 隔离 profile（`tooltrace-r3`）live mount：真实模型经 `read` 工具读取只读样本文件，50 次真实工具调用全部落盘；每批中途/末尾 `/tools-stats` 分别看到累计 2 次与 5 次（逐批 2/5、7/10…47/50），无 `NaN`、损坏告警或异常。
- 同一份含 1 条合法 + 1 条 `1e999` + 1 条负数大小的 JSONL：原版 `/tools-stats` 计成 3 次且静默接受 `/tools-stats foo`；修复后只计 1 次并提示“⚠ 2 行损坏被跳过”，`/tools-stats foo` 返回用法错误。
- 数据目录里放名为 `tool-trace-2026-11.jsonl` 的目录：原版 `/tools-stats` 抛 `EISDIR: illegal operation on a directory, read`；修复后跳过该条目并正常输出统计。
- 结果体大小的提取依赖下游结果形状（content 为字符串时精确，其他形状序列化估计）。
