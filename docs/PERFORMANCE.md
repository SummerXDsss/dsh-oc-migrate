# 迁移性能：测了什么，怎样复跑

测试日期：2026-12-02。Apple M2 Pro、16 GiB、macOS 27.3 arm64、Node.js 25.8.2。输入全部为合成数据。用三种口径分别回答三个问题：格式转换本身要多久、从命令行跑一次还要多久、真正写进 OpenCode 又要多久。

## 核心与 CLI

每批 6 条会话、每条 24 轮，共 288 条用户/助手消息，内含 36 次历史工具调用。每个场景先预热 2 批，再测 7 批；下表是每批中位数，不是单条消息延迟。完整性检查在每批计时后执行，不设依赖机器速度的通过门槛。[原始样本及输入字节数](performance/core-macos-arm64.json)。

| 场景 | 中位数 | 实测范围 |
| --- | ---: | ---: |
| DSH → OpenCode 1.x（内存） | 4.86 ms | 4.73–6.00 ms |
| OpenCode 1.x → DSH（内存） | 10.75 ms | 9.90–11.85 ms |
| DSH → OpenCode 2.x（内存） | 3.83 ms | 3.40–3.98 ms |
| OpenCode 2.x → DSH（内存） | 7.41 ms | 6.63–9.65 ms |
| DSH → OpenCode 2.x（CLI convert） | 147.56 ms | 142.83–153.05 ms |

CLI 每批启动新的 Node 进程，包含读取迁移包与写出文件，不包含 OpenCode 原生导入。反向测试从两代对应的原生消息形状开始，不使用原始 DSH 数据直接还原。各场景都检查消息数量及每轮的正文、思考、历史工具参数和结果。

把消息数扩到十倍（30 条会话 × 48 轮，2,880 条消息，360 次历史工具调用），同样预热 2 批、正式测 7 批。按 1.x／2.x 排列，正向内存转换中位数为 **46.37／33.79 ms**，反向为 **79.04／71.10 ms**，CLI 转换为 **233.64 ms**。[大批量原始样本](performance/core-10x-macos-arm64.json)。这组只测转换，不含原生导入。

从源码仓库根目录运行：

```bash
npm ci
npm run --silent bench > core.json
# 复跑 10 倍消息负载
npm run --silent bench -- --sessions 30 --turns 48 --warmup 2 --samples 7
```

## OpenCode 原生导入 A/B

针对 [#7](https://github.com/SummerXDsss/dsh-oc-migrate/issues/7)，比较优化前 `a139a31` 和优化后 `666fb4d`。每次用同一份带项目名、正文、思考和工具结果的小会话，在全新临时数据库里首次导入。每个版本每组取 5 个样本，轮换两份源码的执行先后。HOME、XDG 目录和任务目录隔离；开始前由原生 CLI 确认数据库路径，返回值不一致即停止。

| 真实 CLI | 优化前中位数 | 优化后中位数 | 耗时变化 | 内部完整导出调用/次导入 |
| --- | ---: | ---: | ---: | ---: |
| 1.19.3 | 3.29 s | 1.73 s | 47.3% 更短 | 5 → 2 |
| 2.4.3 | 2.66 s | 2.05 s | 23.1% 更短 | 5 → 2 |

[20 次实际导入的原始记录](performance/native-macos-arm64.json)包含每轮顺序、耗时、完整导出次数、结果凭据和两份关键源码的 SHA-256。

只计 `MigrationStore.receive({importNow:true})` 的墙钟时间（含转换、落盘、原生子进程、内置回读和项目名处理）。建库路径探测和版本检查在计时前；另外一次独立原生导出、4 条消息的完整比对以及具名项目的名称检查在计时后。1.19.3 在此空目录使用全局项目，2.4.3 为其分配并命名独立项目，两代间的绝对耗时不宜直接比较。样本不包含真实桌面扫描、Windows 磁盘或用户的 226 条会话，不据此推算全程提速。

在 macOS/Linux 终端复跑本次对比（需能取得这两个源码提交和相应 CLI）：

```bash
run=$(mktemp -d)
mkdir "$run/before" "$run/after"
git archive a139a31 | tar -x -C "$run/before"
git archive 666fb4d | tar -x -C "$run/after"
npm ci --prefix "$run/before"
npm ci --prefix "$run/after"
npm install --prefix "$run/v1" --no-save opencode-ai@1.19.3
npm install --prefix "$run/v2" --no-save @opencode/cli@2.4.3
npm run --silent bench:native -- \
  --baseline "$run/before" --candidate "$run/after" \
  --v1 "$run/v1/node_modules/.bin/opencode" --v2 "$run/v2/node_modules/.bin/opencode" \
  --samples 5 > native-ab.json
```
