# 发布检查清单

两条自动门槛由 `.github/workflows/release.yml` 跑，过不了不会建 Release：
`node --test test.mjs`、`node scripts/version.mjs check`。
剩下的靠人眼看，按下表过。**A 表全过了再推 tag** —— tag 推出去再撤要删远端 tag，麻烦。

命令都在项目根目录跑。

## A. 发版前

| # | 检查项 | 怎么验 | 算通过 |
|---|---|---|---|
| A1 | 版本号已 bump | `node -p "require('./package.json').version"`，再看 `git diff -- package.json` | 打出的是目标版本；diff 里只有 `version` 一行变化，没有顺带的依赖/字段改动 |
| A2 | CHANGELOG 已写，不是空骨架 | `node scripts/version.mjs check`；`node scripts/version.mjs notes` | 两条都 exit 0。`check` 有 WARN 就先看 WARN（空子节能过 check）；`notes` 抽出来的就是 Release 正文，读一遍通不通顺、有没有漏掉的改动 |
| A3 | 测试全绿 | `node --test test.mjs`；`node scripts/check.mjs` | 两条都 exit 0；单测 `fail 0`；`check.mjs` 最后一行是「全部通过」。`check.mjs` 里契约基线那一项显示 SKIP 也可（`.code/` 不进 CI） |
| A4 | 真机冒烟通过 | `node scripts/smoke.mjs`（要网关已登录；默认零 token 本地路由探针，加 `--paid` 再发一条付费 sanity）；再在宿主里真发一轮流式对话 | smoke exit 0；对话流里 `completion_tokens` 不为 0、`finish_reason` 不是 `upstream_timeout`、最后有 `[DONE]`。单测上游是 mock，绿了不代表能用 |
| A5 | 契约 diff 无意外变化 | `node scripts/contract-diff.mjs` | exit 0 并打出「契约无变化」。有增删行就逐条确认是**本机 magpie 升级**引起的、与这次改动无关；确认后才 `--update`，而且单独提交，别和版本 commit 混在一起 |
| A6 | 工作区干净、tag 没被占 | `git status --porcelain`；`git tag -l "v<版本>"` | 第一条无输出（release-notes 之类的临时文件别留着）；第二条无输出。tag 已存在就别复用，删 tag 另行授权 |

## B. 发版后

| # | 检查项 | 怎么验 | 算通过 |
|---|---|---|---|
| B1 | 发版 workflow 绿 | `gh run list --workflow=release.yml -L 1` | 最新一条是 `completed success`。失败就先看日志里是哪一步：单测／版本号对不上／正文抽取 |
| B2 | Release 正文是这一版的内容 | `gh release view v<版本> --json body -q .body`，和 `node scripts/version.mjs notes` 的输出比对 | 两段一致；正文里只有本版小节，没有别版条目，也没混进 `## <版本>` 标题行 |
| B3 | tag 指向发版那个 commit | `git rev-list -n1 v<版本>`；发版时记下的 `git rev-parse HEAD`；`gh release view v<版本> --json targetCommitish` | 三者是同一个 SHA（比前 7 位一致）。不一致说明 tag 打在旧的 commit 上，Release 内容与代码对不上 |
| B4 | 装一次能用 | 新 profile 或另一台机器：`magpie plugin add github:nircikt/magpie-musicbuddy`，然后 `magpie plugin list \| grep musicbuddy`、`magpie plugin login musicbuddy`、`magpie provider on musicbuddy`，发一轮对话 | list 里那一行带 `(magpie-musicbuddy <新版本>)`；`magpie quota musicbuddy --json` 能读到余额；对话有正文、结尾有 `[DONE]` |
| B5 | 从旧版升上来不炸 | 已装旧版本的机器：`magpie plugin update`，再 `magpie plugin list \| grep musicbuddy` 和 `magpie provider on musicbuddy` | 版本号变成新的；重新 `provider on` 后对话照旧（升级会重载 kernel，provider 会掉，这是已知行为，不是 bug） |

## 一次完整的发版动作

```bash
node scripts/version.mjs bump minor      # 或 patch / major
# 填 CHANGELOG.md 里新插的小节，删掉用不上的子节
node scripts/check.mjs                   # A3
node scripts/version.mjs check           # A2
git commit -am "chore: 发布 0.3.0"       # 版本号和 CHANGELOG 同一个 commit
git tag v0.3.0                           # 先确认 A1-A6 全过
git push --follow-tags                   # release.yml 由这个 tag 触发
```

带 `-` 的 tag（例如 `v0.3.0-rc.1`）会被 release.yml 发成预发布。
tag 与 `package.json` 的 version 必须一致，否则 workflow 第一步就停。
