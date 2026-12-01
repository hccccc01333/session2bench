# session2bench

[![test](https://github.com/hccccc01333/session2bench/actions/workflows/test.yml/badge.svg)](https://github.com/hccccc01333/session2bench/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

把真实开发会话变成 benchmark 数据集，并且**度量一段会话到底能不能长出可用的评测题**。

一个独立的命令行工具和研究项目——**不是编辑器插件，不依赖任何评测平台，也没有运行时耦合**。当前支持的会话格式是 DeepSeek Harness（DSH）的 `.jsonl` / `.jsonl.zstd`；解析器是独立的，换格式只需替换一个模块。零外部依赖。

## 核心结论

从 2,080 轮真实开发会话出发，量出来的漏斗是这样的：

```
2,080 轮
  → 1,234 条需求         （59%）
  → 1,234 条 item        （100%   ← 抽取不是瓶颈）
  → 260 条带可执行 check  （21%    ← 第一个真瓶颈）
  → 77 条 check 覆盖本轮   （30%）
  → 9 条目标模型够得着      （12%）
  → 1 条判分器可靠          （11%）
最终可用产出率 ≈ 0.05%
```

**瓶颈不在转换算法，在「可验收性」。** 九成轮次卡在「长出来的题没有可执行验收」和「改动范围太大」。

完整数据、复现命令与已知限制见 [EVIDENCE.md](EVIDENCE.md)。

## 3 分钟上手

仓库带一段虚构的 4 轮会话，零依赖、零 API：

```bash
node src/cli.js grow examples/demo-session   # 这段会话能长出几条题
node src/cli.js build examples/demo-session/session.v4.jsonl --out items.jsonl
node src/cli.js health items.jsonl           # 长出来的题合不合格
```

第一行输出：

```
会话 1：轮次 4 → 需求 2 → item 2 → 带 check 1 → 健康 1
```

一好一坏两条需求，差别一目了然。报告写到 `grow-report.md` / `health-report.md`。

> 第三条命令会返回退出码 **1**——因为有一条题被判定为「阻断」。这是守门员的约定（有阻断即返回非零，方便接进 CI），不是运行失败。

## 三关

三个关口各自抓不同的失败，串起来形成闭环：

| 关 | 命令 | 判什么 | 成本 |
|---|---|---|---|
| A 会话健康度 | `health` | 需求可判定 / 改动范围 / check 覆盖本轮 / gold 完整 / 依赖可解析 / 可执行验收 / 接受信号 | 0 元、秒级 |
| B 能不能长出题 | `grow` | 轮次 → 需求 → item → 带 check → 健康的漏斗与掉队归因 | 0 元、会话级 |
| C 因果可靠 | `loop` | 环境能跑 + 初始态失败且 gold 态通过 | 0 元、分钟级 |

A 关单独不够用：拿 9 条已知答案的题做回归，它抓到 6 条真问题，但「依赖没入库」「测试真的失败」这两类它结构上看不见，必须靠 C 关实跑。`loop` 把失败原因翻译回 A 关的规则，命中的标「已覆盖」，没命中的标「**待补**」——那就是下一版要加的规则。

## 它不做什么

- 不修改你的仓库：`snapshot` 全程只读 git，`gradeaudit` / `run-agent` 都在临时副本里跑
- 不替你判断「这段会话写得好不好」：它只量「能不能长出可验证的题」
- 不绑定模型：判分用的是会话里真实跑过的命令，不是 LLM 打分（LLM 只做可选的精修与审计）

## 已知限制

1. **样本量小**：9 条候选只有 1 条可靠，区分度需要更多同类题才能判定。
2. **只验证了 2 个项目**：跨项目泛化未测。
3. **全量 build 会 OOM**：一次性处理上千个会话需要逐会话调用（`tools/pool-probe.mjs` 是这么做的）。
4. **check 与平台绑定**：会话里的 PowerShell 展示管道已自动清理，但 `Get-ChildItem` 这类 cmdlet 仍无法跨平台。
5. **rubric 仍需人工过一遍**：LLM 可能把助手的执行声明当成用户要求。

## 文档

| 文件 | 内容 |
|---|---|
| [EVIDENCE.md](EVIDENCE.md) | 每个数字的出处、复现命令、已知限制 |
| [docs/ENGINEERING.md](docs/ENGINEERING.md) | 完整工程记录：快照重放、判分器隔离、踩过的坑 |
| [examples/README.md](examples/README.md) | 示例会话说明 |
| `node src/cli.js help` | 全部 32 个命令 |

## 许可

[MIT](LICENSE)
