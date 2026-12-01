# 示例会话

`demo-session/session.v4.jsonl` 是一段**完全虚构**的 4 轮开发会话，用来在没有真实项目、不花任何 API 额度的情况下跑通整条链路。

它刻意包含一好一坏两种需求：

| 轮次 | 用户说 | 会发生什么 |
|---|---|---|
| 1 | 「把 `export.py` 的 CSV 导出改成 UTF-8 BOM……只改这一个文件。」 | 长出健康题：2 个文件、带 `pytest`、有明确接受信号 |
| 2 | 「可以」 | 接受信号，不是新需求 |
| 3 | 「优化一下页面加载」 | 被判为需求，但抽不出可执行验收 → 掉队 |
| 4 | 「继续」 | 接受信号 |

## 跑起来

```bash
# 第二关：这段会话能长出几条题
node src/cli.js grow examples/demo-session

# 生成 items，再用第一关打分
node src/cli.js build examples/demo-session/session.v4.jsonl --out items.jsonl
node src/cli.js health items.jsonl
```

预期输出：

```
会话 1：轮次 4 → 需求 2 → item 2 → 带 check 1 → 健康 1
```

对应的两份报告会写到当前目录（`grow-report.md` / `health-report.md`），里面能看到「优化一下页面加载」这条为什么掉队。

## 再往下跑

示例会话的 `cwd` 是虚构的 `D:/examples/demo-shop`，所以 `snapshot / materialize / loop` 在这里会跳过工作区部分。要往下跑，把它换成一个真实的 git 仓库，并保证工作区里有 `export.py` 和 `tests/test_export.py`。
