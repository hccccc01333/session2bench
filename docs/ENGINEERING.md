# 工程记录

> 本文是完整开发记录。落地页见 [README.md](../README.md)，实测数据见 [EVIDENCE.md](../EVIDENCE.md)。

## 起点

一个想法：**在 DSH 里给模型提需求、反复调试到满意，这段会话本身就是一条 benchmark**。一个项目里开多个会话、累计上百个需求，就自然形成了一个评测数据集。DSH 又能看到完整轨迹、能导出，所以这件事可以自动化。

这个仓库把它做成了工具：

```
DSH 会话（.zstd / .jsonl）
   → 真实需求识别
   → 每个需求一条 item
      ├─ prompt：用户原话
      ├─ context：前置需求（多轮依赖）
      ├─ rubric：从对话抽出的验收标准
      ├─ gold：从 edit/write 调用还原的改动文件
      ├─ verifier：接受信号 + 可执行检查命令
      ├─ trajectory：压缩后的工具调用轨迹
      └─ workspace：基线 commit + 轮次开始时的文件快照
   → items.jsonl + 人工复核清单
   → 质量打分 + 去重（curate）
   → gold 状态验证（validate：跑 check + judge 逐条验 rubric）
   → 轨迹质量分析（trace：错误率 / 重复调用 / 读写比）
   → 脱敏 + 去污染切分 + 数据集卡
   → 标准 benchmark YAML
```

## 关键设计：对话就是判定器的原料

「我自己觉得不错」不是一个可执行的判定，但对话里其实写清了判定依据：

| 对话里的东西 | 变成什么 |
|---|---|
| 需求原话（「优化首页加载速度…」） | 验收标准的主干 |
| 后续纠正（「不对，应该是…」「还是丑，继续改」） | 边界条件 / 负面约束 |
| 最后那句「可以」「继续」 | 接受信号，标记这条确实完成了 |
| 会话中跑过的 `pytest` / `npm test` | 可直接执行的 `check` 命令 |

工具用规则把这些抽成 `rubric`；LLM judge 再按 rubric 去评新 agent 的产出。这就是从「主观满意」到「可复现判定」的桥。

接受信号在内测数据里长这样：`可以`、`继续`、`可以，不过…`、`继续改吧`。注意「继续」在中文口语里往往是默许上一步完成，工具把它也算接受信号。

## 实测证据

本文里出现的每个数字（产出率、可靠率、通过率）都有出处和复现命令，见 [EVIDENCE.md](EVIDENCE.md)。核心结论：2,080 轮真实会话里，需求轮 100% 能长出 item，但只有 21% 带可执行 check，最终可用产出率约 0.05%。

## 3 分钟上手（不需要真实会话）

仓库里带了一段虚构的 4 轮示例会话，零依赖、零 API：

```bash
git clone <repo> && cd session2bench
node src/cli.js grow examples/demo-session      # 这段会话能长出几条题
node src/cli.js build examples/demo-session/session.v4.jsonl --out items.jsonl
node src/cli.js health items.jsonl              # 长出来的题合不合格
```

第一行会输出 `轮次 4 → 需求 2 → item 2 → 带 check 1 → 健康 1`——一好一坏两条需求，差别一目了然。报告写在 `grow-report.md` / `health-report.md`。

跑通之后再换成自己的会话目录（"快速开始"里所有命令的第一个参数都是会话或 items 路径）。

## 快速开始

需要 Node.js 22+（用到内置 `node:zlib` 的 zstd 支持）。

```bash
NODE=/path/to/node

# 看一个会话里有哪些轮次、哪些是需求
$NODE src/cli.js inspect <session.v4.jsonl.zstd> --max-turns 30

# 统计一个会话目录能产出多少条
$NODE src/cli.js stats <会话文件或目录>

# 批量生成 item 与人工复核清单
$NODE src/cli.js build <会话文件或目录> --out items.jsonl

# 只导出带明确接受信号的高质量 item
$NODE src/cli.js build <路径> --out accepted.jsonl --require-acceptance

# 导出标准 benchmark YAML
$NODE src/cli.js export items.jsonl --out benchmark/ [--bundle]
                                                         --bundle 把工作区拷进导出目录，YAML 用相对路径，成品可整体拷走

# 用 LLM 把规则 rubric 精修成可判定的验收条目
$NODE src/cli.js refine items.jsonl --out refined.jsonl [--limit 10] [--model hy4-flash-free]

# 质量打分、近似去重，产出成品测评集 + 报告 + benchmark YAML
$NODE src/cli.js polish items.jsonl [--out polished.jsonl]
                                                        清理 rubric 里的接受信号/执行声明/验证命令
$NODE src/cli.js audit refined.jsonl [--report audit.md] [--out audit.json] [--filter]
                                                        LLM 审计精修 rubric 是否忠实于用户原话，标记无依据条目
                                                        --filter 输出剔除 unsupported 后的 items（原稿保留在 rubricOriginal）
$NODE src/cli.js apply-audit items.jsonl --audit audit.json [--out audited.jsonl]
                                                         复用已有审计结果剔除 unsupported，无需重跑 LLM
$NODE src/cli.js checks items.jsonl [--normalize] [--out checks.jsonl]
                                                        检查 check 可移植性，去掉展示管道与重定向
$NODE src/cli.js curate items.jsonl --out curated.jsonl [--min-score 65] [--benchmark benchmark/] [--distinguish]

# 发布前体检：id 冲突、prompt 过短/疑似粘贴长文、rubric 噪音、编造的版本号、可评分性等（有 error 退出码为 1）
$NODE src/cli.js doctor curated.jsonl [--report doctor-report.md] [--check-workspace]

# 人工复核：编辑 items.review.md 里的决策/评分/prompt/rubric，然后回写
$NODE src/cli.js apply-review items.jsonl --review items.review.md [--drop-rejected]

# 用 gold 状态验证题目本身：执行 check，并让 judge 逐条验 rubric
$NODE src/cli.js validate curated.jsonl --out validated.jsonl [--no-check] [--no-judge]

# 把每条 item 绑定到轮次开始时的仓库状态（同一项目的会话要一起给）
$NODE src/cli.js snapshot refined.jsonl --sessions <该项目的会话目录> --out snapshots/

# 把快照还原成独立工作区，再导出成自包含 benchmark
$NODE src/cli.js materialize snapshots/items.snapshot.jsonl --out workspaces/
$NODE src/cli.js export workspaces/items.materialized.jsonl --out benchmark/ [--bundle]
                                                         # --bundle 需在工作区还在本地时执行

# 发布前：脱敏、去污染切分、生成数据集卡
$NODE src/cli.js sanitize validated.jsonl --out sanitized.jsonl [--keep-workspace]
                                                         # 默认连 workspace 路径一起脱敏
$NODE src/cli.js split sanitized.jsonl --out dataset/ [--holdout 0.2] [--seed 42]

# 分析参考轨迹质量（错误率、重复调用、读写比）
$NODE src/cli.js trace items.jsonl --out traced.jsonl

# 质量保障：弱 rubric 筛查、实测区分度、六维发布门禁
$NODE src/cli.js distinguish curated.jsonl [--filter] [--out distinguished.jsonl]
$NODE src/cli.js trial curated.jsonl --times 3 --out runs.jsonl    # 文本作答区分度，消耗 LLM 积分
$NODE src/cli.js run-agent curated.jsonl --limit 3 --out agent-runs.json  # 真实工具执行，消耗 LLM 积分
$NODE src/cli.js gate curated.jsonl --runs runs.jsonl --out quality-gate.md

# 浏览器批量复核（启动后打开提示的 http://127.0.0.1:8765）
$NODE src/cli.js review-web curated.jsonl [--out reviewed.jsonl] [--port 8765]
```

所有命令都必须显式给出会话/文件路径，没有内置默认目录。DSH 本机会话通常位于 `~/.dsh/sessions`（Windows 上是 `%USERPROFILE%\.dsh\sessions`）；也可以传任何自己导出的会话文件（支持纯 JSONL 和拼接 zstd）。

实测：本机一个中大型 Python 项目的 140 个会话里识别出 **978 轮、546 个需求**，其中 57 条带明确接受信号。这就是一个现成的百题级 benchmark 雏形。

### LLM 精修用的 API

`refine` 默认走 OpenCode Go 网关的 **`hy4-flash-free`**：

- 端点：`https://opencode.ai/inference/go/openai/v1/chat/completions`
- 必须带 `x-opencode-session: dsh-harness`（网关缺这个头会 400）
- 密钥运行时从环境变量 `OPENCODE_GO_API_KEY` 读取，没有就读 `~/.dsh/.credentials.yaml` 的 `refs`，**不写进代码**
- 可用 `--model` 换模型，`--concurrency` 控制并发；单条失败会保留规则 rubric 并写进 `warnings`，不会中断整批

精修前后对照（真实 item）：

> 规则版：`性能优化，等等，或者是找bug`
>
> 精修版：`针对每次打开固定内容却要算很久的问题，优化后固定内容不应每次打开都重新计算，打开过程不应再因该计算产生等待。`

精修后的 item 保留 `rubricRules`（规则原稿）、`rubricKinds`（requirement / constraint / acceptance）和 `verifier.refined`（模型、时间、说明），方便追溯。`rubricKinds` 与 `rubric` 一一对应，`polish` / `audit` / 人工复核改动 rubric 时会同步裁切或丢弃 kinds，避免按位置对应时错位。

### 工作区快照

`snapshot` 不需要修改用户仓库，全程只读 git：

1. 找轮次开始前最近的 commit 作为基线（用 commit 时间，不是作者时间）
2. 把该项目所有会话里的 `write` / `edit` 调用，以及 `pwsh` 命令里的 `Out-File` / `Set-Content` / `Add-Content` / `WriteAllText` / `Copy-Item` / `Move-Item` / `python -c` 写文件，按时间摊平。纯 shell 改过的文件即使没被 `edit`/`write` 工具碰过，也会按「同会话、同轮次、时间窗内」补进快照——否则 `gold` 里没有它，交付给模型的工作区就缺本轮产物。补路径时不能全量加 `edits`（按 cwd 汇总了所有轮次），否则会把无关文件拖进来。
3. 从基线 commit 读文件内容，重放到轮次开始 → `before`，重放到轮次结束 → `after`；`edit` 匹配加了 CRLF/LF 容错
4. 对 `读文件 → 若干次 replace → 写回` 型脚本做静态求值（`src/evaluate.js`），不执行会话里的任意代码，只把替换序列交给重放器
5. 只保存本轮改动过的文件（最多 1 MB/文件），压成 `<id>.json.zstd`

`materialize` 用 `git clone --shared --no-checkout` 复制基线，再覆盖 `before` 文件，得到独立工作区；导出的 YAML 会把 `workspace` 指向它。实测两条真实 item 的快照压缩后约 290 KB，`materialize` 后能直接还原出轮次开始时的 `bp_camp.py` / `v3/serve.py` 等文件。

表达式求值覆盖了 PowerShell 的 `ReadAllText` / `.Replace()` / `WriteAllText`、Python 的 `read_text` / `.replace()` / `write_text` / `write_bytes`（含 `'\r\n'→'\n'→'\r\n'` 这类换行符转换）。真实项目 141 个会话里识别出 102 条这类替换链。

基线校准（可选）：最近的 commit 未必包含轮次前的全部改动。给 `snapshot` 传 `--candidates 6` 会试多个候选 commit，选「到轮次开始时重放冲突最少」的那个，并在快照里记录 `baseScore` / `baseCandidates`。默认只用最近的 commit（快）；本次真实数据上校准没有改变选择，所以默认关闭。`--sessions` 要给同一项目的**全部**会话，否则重放会漏掉早期改动。

### Rubric 清理（polish）

自动抽出的 rubric 里常混着「用户接受信号：可以」「执行声明：我已经改好了」「可执行验证：pytest …」——这些是元数据，不是验收标准，喂给 judge 会稀释真正的需求。`polish` 把它们移到 `rubricMeta`，原始稿留在 `rubricOriginal`，只保留可判定的条目。导出的 YAML 也会自动跳过这些噪音行。

LLM 精修后噪音会换说法重新出现（「用户接受信号为『继续』，完成状态为 accepted；交付说明必须标明 v1.5.31」），而且常和真实需求挤在同一行。所以清理是**按分句**做的：只丢元数据分句，保住同一行里的真实需求（上面的例子会保留「交付说明必须标明 v1.5.31」）。`refine` 的提示词也明确禁止把助手执行声明写成验收条目。

实测：规则抽取版 56 条移除 100 行元数据；LLM 精修版 57 条移除 60+ 个元数据分句，导出 YAML 里接受信号 0 处、展示管道 0 处。

### 发布前体检（doctor）

能被评测器加载不代表题目本身可用。`doctor` 按 benchmark 格式的约束体检 JSONL：

- **error**：id 缺失/重复、归一化后 `caseSegment` 冲突（评测器会直接拒绝）、prompt 短于 10 字、工作区目录不存在
- **warning**：rubric 空或含元数据噪音/笼统条目（「完成」「OK」这类无法判分）、既无 check 又无 expectedTool、check 含平台专有命令、未脱敏的真实路径

输出 `doctor-report.md`，有 error 时退出码为 1，可直接接进 CI。实测发现一条 prompt 为「可以启动服务了」的 item——它其实是接受信号被误判成需求，真实需求全在 context 里。`curate` 现在对这类极短 prompt 强制封顶 40 分，会被 `--min-score 65` 过滤掉；修复后体检 0 error。

### Check 命令规范化（checks）

从会话里抓到的 check 常是 PowerShell 展示管道：`python -m pytest tests -q 2>&1 | Select-Object -Last 30`。末尾的 `Select-Object` 只截断显示，却让管道退出码恒为 0——pytest 失败也会被判成通过。`checks` 会把这类尾段（含 `Tee-Object`，它写日志但同样掩盖退出码）、**前导展示段**（如 `Write-Host start | pytest -q`）和管道中间/末尾的 `2>&1` 剥掉，还原成可移植、退出码正确的命令；`--normalize` 可把结果写回 item（原命令存到 `verifier.checkOriginal`）。实测导出 YAML 里这类展示管道残留为 0。

`validate` 执行 check 和 `export` 生成 `expected.check` 时都会自动规范化，不需要先跑 `checks`。实测 56 条 item 里 14 条被规范化，剩下 40 条本身没有 check。

### 质量筛选（curate）

这一步才是「产出测评集」：把自动生成的 item 按对话证据打分，去掉不能独立理解的口语碎片和近似重复需求。

| 维度 | 加分 / 扣分 |
|---|---|
| 接受信号 | accepted +25 / implicit +8 / corrected −12 / unresolved −25 |
| rubric | ≥3 条 +8；LLM 精修 +10；保留规则原稿 +4 |
| 可执行 check | +10 |
| 快照 | 绑定 commit +3；工作区已物化 +3；无告警 +6 |
| prompt 质量 | 口语词 ≥4 个 −14；短于 30 字 −5 |
| 轨迹规模 | 1–300 次调用 +3；>1000 次 −5 |
| 去重 | 字符 bigram Jaccard ≥0.75 判定近似重复，−35 并淘汰 |
| 验证 | check 通过 +8 / 失败 −12；judge 通过 +10 / 失败 −15 |
| 人工复核 | 采纳 +10；拒绝 −40；人工评分按 40% 权重混入 |
| 版本号编造 | rubric 含用户原话没有的 `vX.Y.Z` −25（在封顶后扣） |
| 笼统验收标准 | 「完成」「OK」等无法判分的条目每条 −10（与 `doctor` 的 `vague-rubric` 共用判据） |
| 可区分性门槛（可选） | `--distinguish` 开启后，rubric 里只有复述需求的弱条目会被直接淘汰（strongRate < 0.5） |

分数封顶 100；等级按同批数据的相对排名划分（A 前 25%、B 接下来 35%、C 其余），避免「全员 A」。输出 `curated.jsonl`（每条带 `quality`）、`curation-report.md`，以及可选的 benchmark YAML。版本漂移扣分放在封顶之后，否则原始分超过 100 时会被截掉、起不到降分作用；它和 `doctor` 的 `version-drift` 告警用同一套检测（`findVersionDrift`），体检发现的问题会真正影响选题。

`build` 会生成 `*.review.md`，每条 item 都有「人工决策 / 人工评分 / 修改 prompt / 修改 rubric」四个位置。填好后用 `apply-review` 回写，再跑一次 `curate`，这样人的判断也能影响最终选题。拒绝的决策默认保留并扣分，`--drop-rejected` 可以直接剔除。

### 轨迹质量（trace）

结果对了不代表过程值得学。`trace` 从参考轨迹的工具调用里算：错误率、重复调用率（同工具+同参数的重复次数）、读/写/执行比例、空步骤占比，给出 0–100 的轨迹分。`pwsh`/脚本里的 `Out-File`、`write_text`、`.replace()` 也算写入。分数进入 `curate`：≥80 分 +5，<60 分 −8。实测 56 条平均 96 分，几条问题轨迹被标出（错误率偏高、没有实际文件改动）。

### 浏览器复核台（review-web）

`review-web` 启动一个只监听 `127.0.0.1` 的零依赖本地服务，浏览器打开提示的地址即可逐条复核：搜索/筛选、点「编辑」打开原生 `<dialog>`，选采纳/拒绝/待定、改评分、改需求、改 rubric，保存后直接回写 JSONL。窄容器下表格自动变成带字段标签的卡片，键盘和读屏也能用。

批量操作：表头复选框选当前筛选下的全部条目（半选状态用 `indeterminate` 表达），批量采纳/拒绝/重置；弹窗里的「保存并看下一条」会跳到下一个待定条目。页面顶部还能直接导出合并的 benchmark YAML 或回写后的 JSONL，不用再回命令行跑 `export`。

弹窗里还能展开「前置需求」「本轮关键步骤」「原始规则稿与警告」，复核时不用跳出页面翻会话。顶部进度条实时显示已决策比例。

Web 回写和 `apply-review` 用的是同一套逻辑，二者产出的 `review` 字段完全兼容；复核完照常跑 `curate` 让人工判断进入质量分。

### 发布前验证（validate）

`curate` 的分数是启发式的；`validate` 才验证题目本身是否自洽：

1. 在 **gold 工作区**（初始工作区 + `gold.after` 的临时副本）执行会话里记录的 `verifier.check`（`--check-timeout` 控制超时，`--no-check` 跳过）。check 是「任务完成后的验收命令」，只有标准答案状态下通过才算判分器有效；源工作区全程只读。同一条命令也在初始态跑一次记为 `checkInitial`，只用于区分度（初始应失败），不参与题目合格判定。
2. 用 OpenCode Go 的 `hy4-flash-free` 充当 judge，把轮次结束时的文件状态喂给它，逐条判断 rubric 是否真的被满足（`--no-judge` 跳过）；LLM 调用带退避重试，偶发 429/5xx/网络抖动不会让单条验证直接失败

输出 `validation.check / checkInitial / checkBasis / judge` 和 `validation-report.md`。报告末尾单列「判分口径与区分度」：gold 副本验证了几条、其中「初始 fail + gold pass」的真正可区分判分器有几条。**全项目口径统一为 gold 态应 pass**——`validate`、`gradeaudit`、导出的 `expected.check` 用同一套判据，此前「初始工作区跑 check、把 fail 当缺陷」的错误口径已修正。缺 `after` 的老数据降级为直接跑并标 `checkBasis: direct`，区分度记 skipped。验证后再跑一次 `curate`，gold 态失败项会被降分。

注意：item 没有 gold 文件状态（例如纯讨论轮次，快照里没改动文件）时，judge 无法按文件判定，会标为 `inconclusive` 而不是 `fail`——这是数据局限，不是题目质量缺陷，`curate` 不会因此扣分。报告里单列「judge 证据不足」计数。

实测 57 条带接受信号的 item：入选 56 条，分级 A 15 / B 20 / C 21，分数 73–100。

`validation-report.md` 末尾还会给出 **judge 一致性校准**：judge 与确定性 check 的一致率、与人工复核的一致率（人工「采纳」是选题决定而非正确性判定，仅供参考），并按「有 check / 仅 judge」分层统计。LLM judge 与确定性判据不一致时优先信任后者并抽查失败原因——业界实测 judge 自重复一致率 98%，但与真实状态只同意 56%，这个数字不可不看。

### 判分器审计（gradeaudit）

`validate` 用的 `check` 来自会话里真实跑过的命令，但命令本身可能是错的：测试太弱会让未完成的任务也通过，gold 不完整或测试写错会让完成的任务仍然失败。业界审计发现，从未解出的任务里 74% 存在拒绝正确 patch 的假阴性测试。

`gradeaudit` 在**两个状态**下跑同一条 check：物化工作区（任务未完成，期望失败）和应用 `gold.after` 后的副本（任务应完成，期望通过）。据此判定 `reliable` / `false-positive` / `false-negative` / `error` / `skipped`，输出明细 JSON 和 Markdown 报告。审计只在临时副本上操作，绝不改动源工作区；`gold.after` 路径做穿越防护。

### 轨迹分项指标

`trace` 在原有分数之外追加 `metrics` 分项，分开报而不是加权成一个容易被 gaming 的标量：

- `destructiveCalls`：疑似破坏性/覆盖性 shell 调用（`rm -rf`、`Remove-Item`、`git reset --hard`、覆盖重定向等）
- `duplicateWrites`：同一路径被写的额外次数
- `redundantReads`：同一路径重复读、且中间没有写入的额外次数
- `surplusSteps` / `surplusRatio`：结尾无产出的纯读步骤占比
- `flaggedPaths`：涉及问题的路径

这些对应业界的副作用审计（只检查「该做的做了」而不检查「不该做的没做」会奖励破坏性行为）。原有分数口径不变，新指标是独立维度。

### 可靠性统计（reliability）

同一道题跑一次成功不代表稳定。输入每道题的多次运行结果（布尔或 `{success:boolean}`），`reliability` 输出：

- **pass@k**：k 次里至少一次成功的概率
- **pass^k**：k 次全部成功的概率（衡量可靠性，τ-bench 提出）

报告给出 pass@1/2/4/8 与 pass^1/2/4 的逐项结果和组间均值。用组合公式计算，避免枚举展开；`--json` 另存机器可读汇总。

### 决策点级样本（decision-points）

`build` 产出的是「整轮需求 → 验收标准」的样本；还有一条更轻量的路线：把真实轨迹里**有工具调用的步骤**当作决策点，生成「前置轨迹快照 + 当前状态 → 下一步动作 + 行为 rubric」的续写样本。`decision-points` 从现有 items 抽取这种样本，默认每条 item 取靠后的 8 个决策点，前置步骤限 5 条并截断助手摘要。它不需要回放环境、不需要参考答案，适合快速扩充评测覆盖面。

### Rubric 忠实度审计（audit）

`refine` 用 LLM 把口语需求改写成可判定条目，但模型可能把助手的执行声明（「我已经加上了 X」）或凭空补的细节（某个版本号、文件名）当成用户要求。和 `polish` 的规则清理互补，`audit` 把精修后的每条 rubric 拿去和用户原话 + 规则原稿对照，分 `supported` / `derived` / `unsupported` 三类并给出依据。实测抽样 5 条，标出 12 条无依据细节（例如原话只说「定个版本」，条目却写死 `v1.5.31`）。

**审计报告是复核线索，不是自动判据**：LLM 判定偏严，合理的推断也可能被标 unsupported。`--filter` 只是把被标记的条目剔除、原稿留在 `rubricOriginal`，是否采纳仍需人工确认。

审计结论可以按 id 复用：`audit ... --out audit.json` 保存结果后，`apply-audit items.jsonl --audit audit.json` 能随时重新套用（例如换一批 items、或调整了人工决策之后），不必重跑 LLM 花积分。审计文件可以乱序、也可以只覆盖部分 item——按 id 匹配，只有真正没有 id 的纯位置式文件才按顺序回退，不会把别人的判定错套到本条上。

每条审计结果带 `rubricHash`（rubric 内容指纹）。如果审计后 rubric 又被 `polish` 或人工改过，`verdicts[].index` 已经失效，`apply-audit` 会跳过该条并打印告警，避免按旧下标删掉不相干的验收标准。旧格式审计文件没有指纹时照常兼容。

不想跑 LLM 时，`doctor` 有个离线近似检查 `version-drift`：rubric 里出现、但用户原话/上下文/规则原稿都没有的 `vX.Y.Z` 版本号会被标出（实测正好命中上面审计抓的 5 条）。它比 LLM 保守，只抓版本号这类最明显的编造信号。

### 质量门禁（gate）

前面每一环都在生产证据：doctor 体检、validate 验证、gradeaudit 判分器审计、reliability 可靠性、split 去污染、verify 成品自检。`gate` 把这些证据汇总成一张**质量画像**，给出明确的「可发布 / 不可发布」结论——它不重跑 LLM、不重跑 check，只读已有报告。

六个维度，每个都有硬指标和阈值（可在 CLI 用 `--fidelityGoldMin`、`--graderReliableMin`、`--judgeAgreeMin` 等覆盖）：

| 维度 | 关键指标 | 不达标意味着 |
|---|---|---|
| 转化保真度 | rubric 有原稿锚点的比例、gold 覆盖率 | 题目不是从真实需求和真实完成态忠实转来的 |
| 判分器可靠性 | gold 态 check 通过率、gradeaudit reliable 率 | 判分器分不清「做了」和「没做」 |
| 区分度 | 多次运行的 pass rate 是否落在 (0,1) | 题太简单（人人满分）或太难（人人零分），无区分信号 |
| 裁判可靠性 | judge 与确定性 check 的一致率、人工 kappa | LLM judge 不可信 |
| 去污染与安全 | doctor/verify 的 error、同源泄漏 | 成品有不可用题或 train/holdout 泄漏 |
| 可复现性 | manifest 的 schema/ judge 版本/条目数 | 别人无法复现你的结果 |

用法：

```bash
node src/cli.js gate curated.jsonl \
  --doctor doctor.json --verify verify-report.json \
  --gradeaudit gradeaudit.json --runs runs.jsonl \
  --split dataset/split.json --manifest dataset/manifest.json \
  --out quality-gate.md --json gate.json
```

`GO` 表示没有阻断项，`NO-GO` 时退出码为 1，并在报告里逐维列出具体下一步。WARN 不阻断但会醒目标出——**未实测的维度不会自动 PASS**：没跑多次 trial 就别指望区分度维度替你背书。人工标注 kappa 用 `--human-kappa` 传入，这是唯一无法自动产出、必须人来做的一维。

门禁会**按 id 把外部证据与受评 item 对齐**，防止串批：拿 A 批题的 `runs.jsonl` 去评 B 批题会直接判 FAIL（证据串批），部分串批则标 WARN 并只对匹配的题算分；`gradeAudit` 同样核对。样本不足（有 run 的题 <3）也只标 WARN，不会拿两三条就下「区分度不足」的结论。这避免了一种危险的假象：证据本身是错的，门禁却给出一个看似可信的分数。

这次同时统一了判分口径：`validate` / `gradeaudit` / `export` 现在共用 `src/goldworkspace.js` 的同一套 gold 态判据，杜绝「同一条 check 在不同环节得出相反结论」。

### 区分度实测与弱 rubric 筛查

门槛再严也要用真实运行来验。一次真实试点给 10 道题各跑 3 次，结果 8 题满分、1 题零分、只有 2 题有区分度——informative rate 只有 20%。查 judge 证据确认不是放水：模型确实照着 rubric 给出了具体方案。**问题是那 8 题的 rubric 只要求「复述用户说过什么」**，例如「接着做吧，赶紧把这些模块补上去」「现在开始验证 V3 版本所有功能」——模型照念一遍就满分，作为评测题没有区分信号。这个缺陷靠打分发现不了：它们在 `curate` 里都是高分题。

`distinguish` 用纯启发式（零 LLM）把这类弱 rubric 揪出来：识别「是 prompt 的直接复述」「只有泛化动词没有具体对象」「纯口语情绪」三类弱条目，以及带具体数值/文件路径/字段阈值/输出格式的强条目；提取痕迹（用户接受信号、执行声明）不算验收标准。分类优先级 meta > strong > weak，`strongRate ≥ 0.5` 才认定可区分。

```bash
node src/cli.js distinguish items.jsonl [--filter] [--min-strong 0.5] \
  [--out distinguished.jsonl] [--report distinguish-report.md]
```

实测那 10 道题：9 道判 weak、1 道判 good（唯一带 `≤22.5` / `15%` 等具体约束的题）。`curate --distinguish` 把这道门槛前置到选题阶段——同批 10 道只留 1 道，其余在进成品前就被淘汰。

成品集（17 条）也做了完整的多次作答实测：68 次调用、平均 pass rate 97.1%、only 1 条落在 (0,1)——informative rate 5.9%。这坐实了筛查的判断：这批题绝大多数能被模型用语言复述通过，作为评测集缺乏区分能力。门禁据此给出真实的 NO-GO（区分度 FAIL），而不是靠「未实测 WARN」蒙混过关。

### 锚点强化（strengthen）

筛查能挡住弱题，但更想从源头把弱 rubric 改好。`strengthen` 把复述型要求改写成带可判定条件的验收句：

```bash
node src/cli.js strengthen items.jsonl --out strengthened.jsonl [--limit 10] [--concurrency 3]
```

**关键约束：只引用会话里真实存在的锚点，不编造新数值。** 锚点只有三个来源——`after` 里真实改动过的文件、`verifier.check` 里真实跑过的命令、prompt/context 里用户原话明确给出的数值。LLM 只负责判断哪条锚点对应哪条 rubric、改写成可判定句，必须在 `rubricStrength[].evidence` 里引用锚点原文；没有合适锚点的条目保持原样并标 `reason: 没有可用锚点`。这守住了 `refine` 定下的防幻觉红线——靠编造数值换区分度是用保真度买分数，得不偿失。原稿保存在 `rubricOriginal`，`rubricRules` 审计锚点不被覆盖。

实测效果（同一批 17 条）：

| 指标 | 强化前 | 强化后 |
|---|---|---|
| `distinguish` good / weak | 6 / 4 | 13 / 0 |
| 平均 strongRate | 62.6% | 85.3% |
| trial 平均 pass rate | 97.1% | 91.2% |
| trial informative rate | 5.9%（1/17） | 17.6%（3/17） |

强化确实提升了区分度，但**仍远低于 60% 门槛**，门禁依旧 NO-GO。这暴露了数据源的天花板：不少 rubric 来自「优化一下」「做得更好」这类没有具体标准的原话，会话里本就没有可判定的数值，强化也变不出来。真正有区分力的条目（例如「检查 `src/pricing.py`：折扣系数必须 >50% 且四舍五入到两位」）都是用户当时就说清了具体对象和数值的。**结论：区分度的上限在原始会话的质量，不在转换算法。** 工具能保证忠实、能挡住弱题、能把有锚点的题改好，但不能凭空制造会话里不存在的标准。

### 数据源筛选实验

既然上限在原始会话，就反过来筛数据。对全部 1163 条原始 item 做画像：`distinguish` good 只有 110 条（9.5%），weak 高达 893 条（77%）——大部分会话本来就是「优化一下」式的模糊需求，这是区分度的天花板来源。

按「rubric strong + 原始数值锚点 ≥3 + 有完成信号」筛出 15 条高具体性候选（prompt 里就写明了文件作用域、具体阈值、数值要求），重新做 snapshot → materialize → polish → strengthen → sanitize → split → trial 全链路。对比：

| 数据集 | 平均 pass rate | informative rate |
|---|---|---|
| 原始随机 10 题 | 80.0% | 20%（2/10） |
| 强化后随机 17 题 | 91.2% | 17.6%（3/17） |
| 高具体性筛选 15 题 | **66.7%** | **26.7%（4/15）** |

筛选把平均通过率从 91% 压到 67%、区分度从 17.6% 提到 26.7%——**方向对了，但仍未达 60% 门槛**。而且这批只有 9/15 有 gold 快照（60% < 70% 门槛），保真度反而 FAIL。

这说明两件事：① 选对话题确实能造出更有区分度的题；② 单靠筛选还不够——即便是最好的 15 条，模型用语言复述仍能通过一大半。要让 benchmark 真正有区分力，最终还得靠 `run-agent` 那种真实执行判分（模型必须真的改对文件，而不是嘴上说得对）。文本作答的区分度天然有上限。

### 门禁消费真实工具执行（架构收口）

区分度维度现在能直接吃 `run-agent` 的执行结果，不再只能用文本作答的 pass rate：

```bash
node src/cli.js run-agent items.jsonl --limit 11 --times 2 --max-steps 12 --out agent-runs.json
node src/cli.js gate items.jsonl --agent-runs agent-runs.json --out quality-gate.md
```

`run-agent --times N` 每题跑 N 次（每次复制一份干净工作区，互不污染），输出 `{id, runs:[bool...], executions:[...]}`。gate 用 `--agent-runs` 读它，报告里**明确标注口径** `[工具执行]` 或 `[文本作答]`——两种口径不混算，同时给时以工具执行为准（更真实）。

**判据按口径分流**，这是收口时发现的关键错配：文本作答的区分度看「同题多次 pass rate 是否落在 (0,1)」，但 agent 是确定性的，同一题跑两次几乎必然全相同或全不同——套文本判据会得到永远为 0 的假象。工具执行口径改看**跨题难度分布**：

- `passProportion` = 至少成功一次的题数 / 总题数
- `spreadMargin = min(passProportion, 1 - passProportion)`：全过或全不过时为 0（题集太简单或太难，区分不了）
- `spreadMargin < agentSpreadMin`（默认 0.2）判 FAIL，即通过比例要落在 20%~80% 才算有区分度

阈值 `agentSpreadMin` 可用 gate 的 flag 覆盖。`SUGGESTIONS` 也按口径给了不同的下一步。

`trial` 把试点流程固化成命令：每题让模型作答多次、用 judge 按 rubric 逐条判，输出 `runs.jsonl` 直接喂给 `reliability` / `gate`。

```bash
node src/cli.js trial items.jsonl [--times 3] [--out runs.jsonl] \
  [--limit 10] [--model hy4-flash-free]
```

注意：这里的 pass 是 LLM judge 对**文本答复**的判定，不等同于在真实工作区跑通验收命令——`trial` 不执行 agent，区分度信号是「模型能否用语言满足 rubric」。要测「能否真的改对文件」用 `run-agent`。

### 真实工作区执行（run-agent）

`run-agent` 让模型在**临时工作区**里真正调用工具改文件，最后跑 `verifier.check` 判分——这才是「agent 能不能把题做出来」的直接证据。源工作区只读：每题先复制到独立临时目录，agent 在里面随意改，结束即清理。

工具集：读文件 / 写文件 / 编辑文件（首次替换）/ 列文件 / 执行命令。执行命令有白名单（python / pytest / node / npm test / pip），路径做穿越防护，符号链接跳过。模型通过 OpenCode Go 的 function calling 驱动工具循环，默认最多 8 步。

```bash
node src/cli.js run-agent items.jsonl [--limit 3] [--max-steps 8] \
  --out agent-runs.json --report agent-report.md
```

实测 3 道带可执行 check 的题：agent 确实在调工具（列目录 / 读文件 / 尝试跑命令，白名单拦截了 `git status`、`grep` 等），但 3 道都失败——原因是快照还原的工作区里测试文件 import 出错、甚至缺测试文件，check 本身在这个环境里就跑不通。这正是文本作答发现不了、只有真实执行才暴露的问题：它同时说明这些题的 `gradeaudit` 应该判不可靠。**预算也给足**：6 步时模型还没开始真正改文件就需要更多轮次，实测建议 `--max-steps 10` 以上。

### 去污染、脱敏与数据集卡

`split` 先把可能泄漏的 item 聚成簇，三条判据任一命中即同源：① 来自**同一个会话文件**（最强信号——同一会话不同轮次共享前文，若被拆到两边，holdout 的 prompt 里就含 train 轮次的对话）；② 需求文本 bigram 相似度 ≥0.8；③ 同仓库且改动文件 Jaccard ≥0.5。切分按簇走，保证同源条目不会同时出现在 train 和 holdout。同会话聚簇不依赖真实路径：脱敏后 sessionFile 里的会话 id 仍保留（如 `<HOME>/.dsh/sessions/.../session-027af074-.../session.v4.jsonl.zstd`），因此脱敏前后聚簇结果一致。实测最终 55 条入选 item 形成 33 个簇。

`sanitize` 替换绝对路径、家目录、临时目录、邮箱、电话、IP 和疑似密钥，统计每类替换次数，并且对 `trajectory` / `gold` 做**递归**脱敏——它们的工具参数、助手摘要和内容预览里藏着大量本地路径（实测脱敏前 trajectory 有约 1400 处 projectRoot、144 处 home、333 处 IP），只脱顶层字段会让分享出去的 JSONL 依然泄露。默认还会把 `workspace.workspaceDir` / `snapshotFile` 等改成显式占位符（实测脱敏前 55/55 条都漏）。占位路径不会被写进导出的 YAML，避免出现指向不存在目录的假 workspace。需要继续在本地跑 validate/export 时加 `--keep-workspace` 保留原路径。另外，`export` 本身也会对写出的 YAML 做文本脱敏（保留工作区路径用于 bundle 定位），所以即便直接从**未脱敏**的 items 导出，成品 YAML 也不会泄露本地路径——实测修正前 bundle YAML 漏了 3 处 `C:\Users\...`，修正后为 0。

`export --bundle` 会先清空 `--out` 目录再重建；为避免误输入造成不可逆删除，`--out` 指向盘符根目录、当前工作目录或用户家目录时会直接报错拒绝。

**顺序不能反**：`export --bundle` 必须在 `sanitize` 之前。bundle 靠真实工作区路径定位源目录，脱敏后这些路径变成 `<workspaceDir>`，bundle 会产出一份没有 `workspaces/` 的空壳数据集。现在 `export --bundle` 会在清空旧 output 之前直接报错并提示正确顺序。

具体规则再做两轮兜底：① 通用盘符路径——前述三条只认 `Users`/`Projects`/`caches\temp`，但真实成品里还有大量 `D:/某目录/...`、`C:\my-staging` 这类任意目录的盘符路径，统一替换为 `<LOCAL_PATH>`；只替换目录段、保留末段文件名，**否则 `sessionFile` 里的会话 id 会被吃掉，导致脱敏后同源聚簇失效、train/holdout 互相泄漏**。实测修正后残留盘符路径 136→1（剩余 1 处是含竖线的异常路径）。② 裸用户名——路径替换后仍散落着 `pytest-of-<user>`、脱敏脚本源码里的 `r'\b<user>\b'` 等；先从家目录路径和 `pytest-of-<用户>` 收集真实用户名（≥3 字符 ASCII），再对所有文本做整词替换为 `<USER>`。实测残留 17→2（剩余 2 处在同一份脱敏脚本源码里，无完整路径）。

注意它只做正则替换，不保证覆盖所有敏感信息，发布前仍需人工抽查。

`split` 会顺手写出 `DATASET_CARD.md`，包含规模、分层分布、去污染方式、已知偏差和许可占位。也可以单独用 `card` 生成。因为同源条目必须整簇分配，实际留出比例可能偏离 `--holdout` 目标；`split.json` / `manifest.json` 的 `actualHoldoutRatio` 与卡片里的「实际留出比例」会如实记录真实值（所有簇都大于目标时挑最小的簇以压低超调），别只看请求值。

切分完成后用 `verify <dataset目录>` 自检成品：核对 train/holdout 与 `split.json` / `manifest.json` 的计数与 id 是否一致、有无重复或跨切分重叠，并**重新计算一次同源簇**确认没有泄漏；同时检查脱敏标记、可评分条目和数据集卡——还会解析 `DATASET_CARD.md` 里的「总条目/训练集/留出集」数字与实际 JSONL 比对，过期卡片会报 error，复用 `doctor` 做 item 级体检。加 `--bundle <export目录>` 还能核对 `benchmark.yaml` 的 case 与 split 后的 items 一一对应、声明的 `workspaces/` 目录真实存在。有 error 时退出码为 1，报告写到 `verify-report.md`，可直接接进 CI。

## item 格式

```json
{
  "schemaVersion": 1,
  "id": "s4780fa21-t1",
  "source": { "sessionId": "...", "cwd": "...", "turn": 1, "seqRange": [5, 2279] },
  "prompt": "优化首页加载速度，修复缓存没有生效的 bug。",
  "context": ["前一轮的需求……"],
  "rubric": ["性能优化，等等，或者是找bug", "用户接受信号：「可以」", "可执行验证：`python -m pytest tests/ -q`"],
  "verifier": {
    "kind": "rubric+acceptance",
    "accepted": true,
    "status": "accepted",
    "acceptanceMessage": "可以",
    "check": "python -m pytest tests/ -q"
  },
  "gold": { "files": [...], "permanentPaths": ["v3/serve.py"], "touchedPaths": [...] },
  "trajectory": { "steps": [...], "toolCallCount": 394 },
  "workspace": {
    "baseCommit": "621583fb...",
    "snapshotFile": "snapshots/s4780fa21-t1.json.zstd",
    "workspaceDir": "workspaces/s4780fa21-t1",
    "files": ["v3/serve.py"],
    "warnings": []
  },
  "warnings": []
}
```

`verifier.status` 有四档，方便按质量筛选：

- `accepted`：后续有明确接受信号，最适合直接进 benchmark
- `corrected`：后续被用户纠正，说明当时没做完，建议结合修正后的那一轮使用
- `implicit`：本轮正常结束但没有明确表态，可用但需复核
- `unresolved`：被中断或异常结束，通常只作为负例/轨迹数据

## benchmark YAML 导出

`export` 生成通用的 benchmark YAML，项目本身不绑定任何评测器，也不依赖外部服务或插件：

- 每条 item 一个独立 YAML（自带该 item 的 `judge.rubric`），另有一份合并的 `benchmark.yaml`
- rubric 同时写进 case 的 `prompt`（`【验收标准】`段落），因为通用格式的 `judge.rubric` 是 benchmark 级别而不是 case 级别
- 从会话里抓到的测试命令写进 `expected.check`（自动去掉展示管道、`&` 调用符、引号、`if` 包裹和 Windows 虚拟环境 python 路径，产出可直接 `split(/\s+/)` 成 argv 的命令），作为脚本化 grading 的 task-success 信号
- 从参考轨迹里推导写工具（`edit` / `write` / `apply_patch`）写进 `expected.tool`，便于评测器计算 tool-selection accuracy；没有写动作的 case 留空，不误判
- 物化过的工作区会覆盖 `workspace`，所以每条 case 跑在轮次开始时的文件状态上，而不是当前仓库状态

测试套件会校验导出 YAML 的骨架与 case 数量/顺序；项目不调用任何外部评测器。真实成品里 56 条 case 中 37 条带 `tool`、16 条带 `check`。

### 自包含导出（--bundle）

普通导出的 YAML 里 `workspace` 是物化目录的绝对路径，拷到别的机器就失效。`export --bundle` 会把每个工作区拷进 `<out>/workspaces/<id>/`，YAML 里改成 `workspace: "workspaces/<id>"`——评测器按 `benchmark.yaml` 所在目录解析相对路径，所以整个导出目录可以直接打包分享。

导出的目录本身就是一份可分享的成品，除了 YAML 还带 `DATASET_CARD.md`（来源、规模、偏差、隐私）和 `manifest.json`（schema 版本、case 数、质量分级、评分覆盖、bundle 逻辑/实际字节数）。manifest 的 `grading` 如实区分 `scripted`（有 check 或可推导写工具，评测器能脚本化判定）与 `judgeOnly`（只能靠 LLM judge 按最终回答打分，因为参考轨迹用 shell 写文件、没有可复用的 check）：实测 55 条里 38 scripted / 17 judgeOnly。

**注意 `scripted` 不等于「有客观任务完成率」。** 通用评测器的判分逻辑里，`taskSuccess`（任务是否真完成）**只**来自 `expected.check` 的运行退出码；`expected.tool` 只贡献 `toolSelectionAccuracy`（是否调用了预期写工具），无法判断产物是否正确。因此 `grading` 另给出精确拆分：`withTaskSuccessCheck`（能算出客观 taskSuccess）/ `toolOnly`（仅有工具选择准确率）/ `judgeOnly`（靠 LLM judge）。实测 55 条里 16 withTaskSuccessCheck / 22 toolOnly / 17 judgeOnly。想要「带客观完成率」的子集，应挑 `withTaskSuccessCheck` 那部分；`--gradeable-only` 只保证有任意脚本化信号，导出的 38 条里仍有 22 条没有 taskSuccess。

默认开启**内容寻址去重**：每个文件按 SHA-256 只存一份到 `_blobs/`，工作区目录里用硬链接指过去。真实数据里 55 个工作区有 50405 个文件、逻辑大小 1838 MiB，但唯一内容只有 99 MiB（`manifest.json` 的 `logicalBytes` 1,927,459,210 / `storedBytes` 104,239,515）——原本因磁盘不足无法打包的成品现在可以完整导出。预检按内容哈希**精确**算唯一字节数，不再用经验系数误报空间不足。硬链接跨盘失败时自动回退成普通复制，不丢内容；`--no-dedup` 可强制普通复制。工作区里的软链接不会被跟随（避免读到目录外或泄密），导出时会打印跳过数量，若其中含评测所需文件请改成真实文件。

复制前用 `statfs` 预检磁盘空间，不够就报清楚的错误并退出，**不会**复制到一半留下半成品。已验证：bundle 后 55/55 工作区文件可读，硬链接在复制时能正确解引用。

## 三关循环（health / loop）

实测把「会话 → 评测集」的产出率量到了 **1 / 2131 = 0.05%**：2131 条原始 item 里只有 77 条的 check 引用了本轮改动的测试文件，其中 87% 是 6 个文件以上的大改动，剩下 5 条小改动做完因果审计只剩 1 条可靠。瓶颈不在转换算法，而在会话本身长不长得出题。所以把关口前移到会话阶段，做成三关：

| 关 | 命令 | 判什么 | 成本 |
|---|---|---|---|
| A 会话健康度 | `health` | 需求可判定 / 改动范围 / check 覆盖本轮 / gold 完整 / 可执行验收 / 接受信号 | 0 元、秒级 |
| **B 能不能长出题** | **`grow`** | 从会话直接量漏斗：轮次 → 需求 → item → 带 check → 健康 | 0 元、会话级 |
| C 环境可跑 | `loop` | 物化后的工作区能真的执行测试（而不是 collection error） | 0 元、分钟级 |
| D 因果可靠 | `loop` | 初始态失败且 gold 态通过 | 0 元、分钟级 |

```bash
node src/cli.js grow ~/.dsh/sessions/<项目> --out grow-report.md   # 从会话开始，什么都不用准备
node src/cli.js health items.jsonl --json health.json
node src/cli.js loop items.jsonl --sessions ~/.dsh/sessions/<项目> --out loop-report.md
```

`grow` 是「帮别人生长题」那一关：它不需要预先有 items，直接吃会话目录，输出漏斗并对掉队轮次归因。实测一个约 3.8 万文件的大型仓库项目、33 个会话：107 轮 → 判定为需求 32 轮（29.9%）→ **长出 item 32 条（占需求 100%）→ 带可执行 check 只有 5 条（15.6%）→ 健康不阻断 15 条（46.9%）**。

结论很直接：**「能不能长出题」不是瓶颈（需求轮几乎 100% 能长出 item），瓶颈是「长出来的题有没有可执行验收」——只有 15.6%。** 这也是整条链路真正的漏斗口。

A 关的六条规则各有实测出处：需求可判定来自 77% 的模糊需求，改动范围来自 87% 的六文件改动，check 覆盖本轮来自那 4 个假阴性里唯一抓准的一条，gold 完整来自 `contentPreview` 是编辑片段导致 gold 态永远跑不过。

**A 关单独不够用**：在实测的 5 条题上它只抓到了 4 个假阴性里的 1 个——「依赖没入库」和「测试真的失败」这两类它结构上看不见，必须靠 B / C 关实跑。`loop` 把三关串起来，并把 B / C 的失败原因翻译回 A 关的规则：命中的在报告里标「已覆盖」，没命中的标「**否，待补**」——那就是下一版要给 `health.js` 加的规则。

这样每跑一轮守门员本身会变准，形成闭环：**会话行不行 → 能不能长出题 → 题够不够格 → 反过来教你怎么写会话**。

## 已知限制

1. **rubric 即使精修过也要人工过一遍**：LLM 可能把助手的执行声明当成用户要求；`*.review.md` 就是给这个用的，原始规则稿保存在 `rubricRules` 里可对照。
2. **部分 check 仍与平台绑定**：`Select-Object` / `Tee-Object` 等展示尾段和 `2>&1` 已自动去掉，但 `Get-ChildItem` 这类 Windows 专有 cmdlet 无法自动翻译，`checks` 报告会标出来；另外不少 check 引用轮次开始时不存在的测试文件，验证会如实失败。
3. **多轮依赖**：`context` 只保留最近 6 轮需求原话；导出给 agent 时会去重并限长（单条 240 字、合计 1200 字），因为验收标准已经从对话提炼过，全量原始口语会淹没任务——实测总体 prompt 体积降 41%，最坏一条从 6583 字降到 1135 字。文件状态已由 `workspace` 快照覆盖，但由表达式算出内容的脚本写入和会话外手工改动抓不到，会以 `warnings` 标出。
4. **隐私与污染**：item 里含真实项目路径和代码内容，分享前要脱敏；这些需求是某个模型调出来的，用它评别的模型时注意模型特有的习惯。

## 真实数据成品

用一个中大型项目的 258 个会话跑完整链路，最终成品在临时目录（可复现）：

```
build → refine(LLM 全量) → polish → snapshot → materialize
      → curate → export --bundle → sanitize → split → verify → YAML 结构验证
```

最后一步由测试套件自带的 YAML 结构校验完成，不依赖外部评测器。`export` 在选不出任何条目时会明确报错，不会静默写出 `cases:` 为空的 YAML 让评测器跑 0 条还显示「成功」。

- 55 条 case，**55 条都带物化工作区**（每条工作区都有真实文件，不是空壳）
- 37 条带 `expected.tool`、16 条带 `expected.check`，55 条都带【验收标准】
- 切分 train 44 / holdout 11（55 条聚成 33 个簇，同会话条目整簇不拆）
- `doctor` 0 error；导出 YAML 结构校验 55/55 通过

过程中由体检/复现发现并修掉两个真实 bug：

1. 「可以启动服务了」是接受信号，但被 `isRequirement` 当成需求（含「启动」二字）——现在简短的「可以 X 了」判为接受信号，不再生成 item。
2. 写到工作区外的绝对路径（如 `D:/caches/temp/capture_home_hero.py`）会混进 `gold.permanentPaths`，导致快照物化失败——现在 `displayPath` 把工作区外路径直接排除。修复后物化从 56/57 变成 56/56。

## 下一步

- [x] LLM 精修 rubric：把口语需求改写成可判定的验收条目（`refine` 命令；真实 57 条全量精修，0 失败）
- [x] Rubric 清理：`polish` 按分句剥离精修后换说法重现的接受信号/执行声明噪音
- [x] 工作区快照：每条 item 绑定轮次开始时的 git commit，让环境可精确恢复
- [x] 网页版复核界面：`review-web` 本地服务，浏览器里批量改决策/prompt/rubric 并回写
- [x] 轨迹级评测：`trace` 评错误率、重复调用、读写比，结果进入质量分；推导 `expected.tool` 供评测器评工具选择
- [x] 快照补漏：从 `pwsh` 命令里识别 `Out-File` / `Set-Content` / `Add-Content` / `Copy-Item` / `python -c` 写入
- [x] 表达式级写入还原：静态求值 `.replace()` 类脚本（`evaluate` 模块，141 会话识别出 102 条）
- [x] 基线 commit 校准：`--candidates N` 试多个 commit 选重放冲突最少的（默认关闭，本次真实数据无改善）
- [x] 成品筛选：`curate` 打分、去重、分级并导出 benchmark
- [x] 自包含导出：`export --bundle` 把工作区打进导出目录，YAML 用相对路径；内容寻址去重把 1.8 GiB 压到 99 MiB
- [x] 工作区快照已全量应用：真实成品 55/55 条带物化工作区（此前只跑过 2 条样本）
- [ ] 基于文件 mtime 的兜底：`snapshot --mtime` 已实现但未默认启用，本次真实数据里文件在会话后又被改动过，用不上
- [x] 人工复核回写：`apply-review` 解析决策/评分/prompt/rubric 修改并重新参与打分
- [x] 发布前验证：`validate` 执行 check + judge 逐条验 rubric，结果进入质量分
- [x] 发布前体检：`doctor` 按 benchmark 格式约束查 id 冲突/不可用题目，有 error 退出码为 1
- [x] 切分与去污染：按需求相似度和改动文件重叠聚类，train / holdout 不拆簇
- [x] 脱敏与数据集卡：正则替换敏感信息，自动生成 DATASET_CARD.md
- [x] 会话健康度守门员（`health`）：六条实测规则，有阻断项退出码为 1
- [x] 第二关能不能长出题（`grow`）：从会话直接量漏斗并对掉队轮次归因，一条题都长不出时退出码为 1
- [x] 三关循环（`loop`）：A→B→C 串跑，把失败原因翻译回会话侧规则并标出待补规则

## 第一个 GO 数据集

`dataset-go/` 是第一个通过门禁的可发布数据集：**GO（87 分）**，区分度 `[工具执行] PASS`（通过比例 60%、区分裕度 0.4、pass rate 标准差 0.49），零阻断项；其余四维是 WARN（未实测 / 缺报告，不阻断）。

达成它经历了一次方案修正，记录在此避免重走弯路：

1. 起初判断 gold 覆盖率不足是 snapshot 基线选得不好，打算加大 `--candidates` 重跑。**错了**——诊断发现失败的那 5 条是 build 阶段就没提取到文件改动路径的 implicit 轮次（快照 payload 的 before/after 都是 0），`candidates` 只改善重放冲突（有路径可重放时才有用），救不了空快照。
2. 改用「按证据对齐」的思路：goldCoverage 要求有 `after` 或 `gold.permanentPaths`，区分度要求有 agent runs。直接从候选池里取**两者都齐**的题——5 条同时满足，重建 split/doctor/verify，脱敏后重跑门禁，一次拿到 GO。

教训：**门禁各项证据必须来自同一批 item**。拿 A 批的 gold 配 B 批的 run 会得到看似合理但无效的分数（这也是之前给 gate 加按 id 对齐 + 串批检测的原因）。这次是先筛出「全证据题」再跑门禁，而不是事后拼凑。

剩余 4 个 WARN 里，`gradeAudit` 和 `manifest` 补 judge 版本都是自动化、低成本的；`humanKappa` 是唯一必须人工标注的一维。把它们补齐后能让这份 GO 数据集从 87 分继续往上走。

### 判分器可靠性深挖：修了一个真 bug，也撞到能力天花板

补 `gradeAudit` 时发现那 5 条 GO 题的判分器全不可靠（3 假阳 + 2 假阴）——check 是会话里随手跑的回归 pytest，与 rubric 要验收的 UI 需求无关。于是启动「换题 + 因果筛选」：用 gradeAudit 实测「初始红 + gold 绿」来筛 reliable 题。过程中挖出两件事：

**1. 一个真实的快照 bug（已修）**：`snapshot` 原先只按 `--sessions` 目录 + `item.source.cwd` 匹配会话。当一批 item 来自多个项目时，大部分拿不到会话 → edits 为空 → 快照空。改为**优先用每条 item 自己的 `source.sessionFile`** 读 edits（目录匹配仅作 fallback）。修复后，65 条高信号候选从「0 条有 after」变成「65 条有 after、519 个文件」，gradeAudit 的 reliable 命中从 1/65 涨到 **8/65**——这 8 条都是"初始 no tests ran → gold N passed"，是真正的任务验收判据。

**2. `--from-gold-files` 的局限（保留但标注）**：`gold.files` 的 `contentPreview` 是**编辑片段（new_string）而非文件全文**——把它当完整文件写进工作区会让 pytest 报 `IndentationError`（63/65 假阴）。此 flag 只在确实存了完整文件的场景可用，默认不要用；正确路径是从 `sessionFile` 重放完整 edit 内容。

**3. 撞到能力天花板**：这 8 条 check 可靠的题，让当前 agent（`hy4-flash-free`）跑 25 步 × 2 次，**16/16 全失败**且全是 "no tests ran"——agent 把步数全花在 `list_files` + `python -c` 读文件上，**从未调用 write/edit 创建测试文件**。gradeAudit 证明 gold 态能过（把标准答案文件放进去就绿），但 agent 自己写不出来。这不是工具缺陷，是当前模型在这些「创建测试并实现」任务上的能力边界。

结论：**判分器可靠 ≠ agent 能做对**。前者是数据质量，后者是模型能力。good benchmark 需要两者兼具：check 可靠保证"做对了能测出来"，agent 有能力保证"有机会做对"。当前这批数据过了第一关，卡在第二关。下一步要么换更强的 agent 模型/更多步数，要么选 agent 够得着的任务重建数据集。

#### 换 `hungerg-free` 的验证与又两个真 bug

试了 free 模型里的 `hungerg-free`（另外确认网关共有 38 个模型，`hungerg-free` 只是其一）。它对同一条题仍全 FAIL，且连续两次撞 HTTP 429（服务过载）。但这次追执行轨迹又挖出两个 agent 工程 bug，都已修：

1. **`check` 被 cleanRubric 过滤掉了**：`buildUserPrompt` 用 `cleanRubric` 过滤元数据，把 rubric 最后一句「可执行验证：`python -m pytest tests/test_audit_fixes.py`」也删了——而那是唯一告诉 agent「要创建哪个测试文件」的信息。过滤后 agent 只看到「修缓存 bug」，自然不会去创建 check 点名的测试文件，必然 `no tests ran`。修复：把 `verifier.check` 作为明确的「验收命令」重新加进 prompt，并说明「若它引用测试文件你必须创建该文件」。修复后 agent 行为明显变化——它会主动去读该测试文件、跑那条 pytest（退出码 5 = 文件不存在/无用例），证明信息传达到了。
2. **`list_files` 空串报错**：模型常传 `{"dir":""}`，原实现报「路径必须是非空字符串」白费一步；改为空串等同根目录。同时强化 system prompt：读文件必须用 `read_file` 而非 `python -c`/`cat`；命令单行、用 `python` 不用 `python3`；尽快落盘。修复后工具调用从「大量报错」变成「零错误」。

即便如此，agent 在 30~40 步内仍**没写出任何文件**——它读了测试文件不存在、跑了 pytest 后，又陷入 `python -c` 读源码的循环直到步数耗尽。**但换用 `deepseek-v4.1-flash`（主 key 额度不足时换凭据文件里的另一个 ref）后，挖出了真正的根因。**

#### 真正根因：不是模型能力，是 `python -c` 探索陷阱

`deepseek-v4.1-flash` 30 步时同样 0 落盘、全 `python -c`。逐条看轨迹发现：模型偏爱 `python -c` 读文件（能带行号、能 grep、能一次读多段），远胜于只有纯文本的 `read_file`——于是陷入「探索循环」，30 步全部用于逐段读源码，根本没机会落盘。system prompt 里写「用 read_file 不要用 python -c」完全无效，模型不听。

修复：**在 `toolRunCommand` 里拦截「`python -c` + 读文件原语（`open(`/`read_text(`/`readlines(`/`.read(`)」的命令**，明确提示改用 `read_file`（只挡 `-c` 读文件，不影响 pytest / 运行脚本等合法验证）。效果立竿见影：

| | 修复前 | 修复后 |
|---|---|---|
| 工具分布 | 30× python -c 读文件 | 4 write_file + 9 edit_file + 11 run_command |
| check 结果 | `no tests ran` | **7 个测试跑起来：6 passed, 1 failed** |

**这推翻了之前「agent 能力天花板」的判断**——agent 完全够得着，之前全 FAIL 是工具设计缺陷害它没机会落盘。数据集本身是好的：check 可靠 + agent 能做到 6/7，只差一个边界条件（某个取值函数里对 float 直接调了 `.get`）。

剩余不稳定：模型偶尔会自建 `_peek.py` 辅助脚本用 `python _peek.py` 读文件，绕过 `-c` 守卫又陷入探索循环（45 步那次）。这是行为随机性，需要更强的「探索预算」机制，但不影响结论：**数据集经得起验证**。

额度与 key：网关按账号计费，额度耗尽返回 429（附重置时间）。`loadApiKey()` 只读 `OPENCODE_GO_API_KEY`——环境变量优先，其次 `~/.dsh/.credentials.yaml` 的 `refs`；跑非免费模型且主 key 额度不足时，可用 `env:OPENCODE_GO_API_KEY=<另一个 ref>` 显式覆盖，密钥不写进代码。

#### 探索预算机制：端到端打通，但暴露 check 易被 gaming

`-c` 守卫仍不够——模型会自建 `_peek.py` 辅助脚本用 `python _peek.py` 读文件绕过守卫，45 步那次又陷入探索循环。治本方案是**探索预算**（`executeAgent` 的 `exploreBudget`，CLI 用 `--explore-budget`，默认 12）：读/列/命令类调用累计超预算且还没成功落盘时，拦截探索调用、逼它转向 `write_file`/`edit_file`；落盘后解除限制；每 2 次拦截放行 1 次作逃生阀避免误伤需要多读的任务。测试覆盖拦截/逃生阀/落盘解除。

效果：`deepseek-v4.1-flash` + `--explore-budget 10` 跑同一条题，从「0 落盘 no tests ran」变成「4 write_file + 4 read_file + 26 run_command，finalCheck=pass」——**端到端第一次拿到 PASS**。

但必须诚实标注：这次 PASS 是**虚通过**。检查写入内容发现 agent 只写了一个 393B、含 1 个测试的 `tests/test_audit_fixes.py`，**零次 edit_file、完全没改源码**——它自己造了个能通过的简单测试糊弄了 `pytest tests/test_audit_fixes.py`。而 gradeAudit 的 gold 态是会话作者写的完整测试（7 passed）。所以：

- **工具层面成功**：探索预算解决了「不落盘」缺陷，agent 能达成 check 要求
- **数据层面新问题**：这类「check 依赖测试文件」的题容易被 agent 自造测试 gaming——check 可靠（能测出 gold 态通过）不等于防作弊

这是 benchmark 设计的经典对抗问题（reward hacking）。修法不是改 agent，而是让 check 用**会话作者写的固定测试文件内容**（gold.after 里的测试文件）作为 grader——agent 不能自己替换 grader。这也再次说明：判分器必须来自可信的 gold 产物，不能是 agent 可写的路径。测试 209/209 双版本全绿。

#### grader 隔离：已实现，虚 PASS 被识破

实现：`executeAgent` 在跑 check **之前**，从 check 命令里提取测试文件路径（`extractGraderPaths`），用 `gold.after` 里的权威文件内容覆盖回工作区（`restoreGraderFiles`），并把覆盖结果记在 `graderRestored` 便于审计。配套修复：`materialize` 把 `payload.after` 回填到 `item.after`，让下游能拿到 gold 内容（之前只躺在 zstd 快照里）。

验证：同一条题用 `deepseek-v4.1-flash` + `--explore-budget 10` 重跑：
- 修复前（无隔离）：agent 自造 393B 测试 → `1 passed` 虚 PASS
- 修复后（有隔离）：`graderRestored: ["tests/test_audit_fixes.py"]`（4396B 权威测试被放回）→ **4 failed**，agent 没改源码就过不了

**虚 PASS 被正确识破，判分回归真实。** 这是数据集经得起验证的最后一块：check 可靠 + 防 gaming + agent 能落盘。

剩余：agent 行为仍有随机性（这次又 30 次 run_command 探索、没改源码），是该模型在复杂 codebase 任务上的能力问题——但这是**被测对象的能力**，不是数据集缺陷。数据集本身已具备：忠实会话转化、判分器因果可靠、grader 防篡改。测试 211/211 双版本全绿。
