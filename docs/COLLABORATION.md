# 换电脑、换 Codex 账号或两人同时开发

## 第一次在新电脑上使用

首次接手 3.5.18 时使用 `bzyu/codex-handoff` 分支。合入主分支后，新任务从最新 `main` 开始。打开一个空目录，把下面一段发给 Codex。使用带写权限的 GitHub 账号才能把改动推回这个仓库。只有阅读权限时可在自己的 fork 开分支，再提交合并请求。

> 请把 https://github.com/18636543389/marketplace-profit-ledger.git 的 bzyu/codex-handoff 分支克隆到当前空目录。若已有同一仓库，先保留本机改动并获取更新。若该分支已合入 main，使用最新 main。阅读 AGENTS.md、docs/CODEX_CONTEXT.md、docs/handoffs/ 最近的交接和相关代码。若有 .codex-private/接手索引.md，按任务读取对应的私有历史。请用中文说明版本、已完成项、待核项和下一步，然后按我新的要求继续。

安装 Git 和 Node.js 24 或更高版本后也可以手动执行。选择本地开发盘，每台电脑用各自的项目文件夹。

~~~sh
git clone --branch bzyu/codex-handoff https://github.com/18636543389/marketplace-profit-ledger.git
cd marketplace-profit-ledger
git status -sb
git log -1 --oneline
node --test "tests/*.test.mjs"
~~~

把 `git log -1 --oneline` 的提交号与上一台电脑发来的交接提交号核对。若已合并并继续开发，查看较新的提交及其交接记录。用 Codex 打开包含 AGENTS.md 的仓库根目录。已有仓库时先运行 git status -sb，若有未提交工作，先在自己的分支保留它。应用运行数据由服务器和本机各自保存。新电脑要在本地看演示时，用空数据目录，在 PowerShell 中先执行 `$env:OZON_AUTO_SYNC="false"`，再执行 `node src/server.mjs`。

## 两台电脑一起修改

1. 每个任务一个分支，例如甲在 bzyu/ozon-order-count 核对 Ozon，乙在 bzyu/wb-pricing 更新 WB。任务开始前从远端刷新，避免重复修改同一个函数。
2. 完成一个阶段时，对 Codex 说“把本次可共享的决定、验证结果和下一步写进新的交接文件，检查暂存内容，代码和交接一起提交、推送当前任务分支，告诉我分支和提交号。” 有敏感信息的部分保留在本机。
3. 要在另一台电脑上继续尚未合并的工作，直接说“获取远端，切换到刚推送的分支，检查提交号，读新交接后继续”。需要两人并行时分别开分支。已有人在同一分支工作时先协调谁负责推送。
4. 改完后通过 GitHub 合并请求检查和合入 main。另一台电脑说“保留本机改动，快进更新主分支，读取新增交接，再开始我的新任务。” 远端出现分叉时核对差异后合并，避免强推覆盖其他人的提交。

交接分支尚未合入 `main` 时，从刚克隆的交接分支创建自己的任务分支，例如 `git switch -c bzyu/ozon-order-count`。

合并后，工作区干净时可从主分支创建新任务。如果本机没有 `main`，`git switch main` 通常会从 `origin/main` 建立它。

~~~sh
git switch main
git pull --ff-only origin main
git switch -c bzyu/ozon-order-count
~~~

接手另一台电脑已推送的分支时，首次使用以下命令。已有同名本地分支时直接切换后快进更新。

~~~sh
git fetch origin
git switch --track origin/bzyu/ozon-order-count
git log -1 --oneline
~~~

## 项目记忆怎么延续

- 长期有效的业务选择维护在 [项目记忆](CODEX_CONTEXT.md)。每次交接在 [handoffs](handoffs/) 新增一个按日期和任务命名的文件。每份写明原始需求摘要、决定、修改位置、已做验证、未完成项和下一步。分支提交号由 git log 查询。
- 跨账号同步的是 Git 已提交、推送并拉取的内容。原聊天窗口、模型个人记忆、浏览器登录、任务调度和软件数据库由各自的运行环境管理。若本次提供了私下转交的历史包，将其中 .codex-private 文件夹放到克隆目录根部，再让 Codex 读接手索引。该目录被 Git 忽略。历史内容按时间归档，后续任务的变更通过交接文件延续。
- 当两份历史要求冲突时，先按日期找最后一次确认，再用实现和测试复核。示例：经营利润按下单月份含暂估，入账时间用于看平台实际流水；两种结果要标明口径。
- 生产操作只在实际授权的环境执行。其他电脑使用自己的平台和仓库权限，避免复制会话或让多台机器同时对同一账本跑定时任务。


## 转交这次对话的文字

把私有 ZIP 解压到已克隆的项目根目录，保留 `.codex-private/接手索引.md` 这一层目录。解压前检查是否已有同名文件。运行 `git check-ignore .codex-private/接手索引.md` 应输出该路径。新对话可先读索引，再按日期读取相关讨论。原始图片、账号凭据和工具输出都不在文字包中。归档只反映导出时的进度。以后每完成一个阶段，把可共享的决定写入 `docs/handoffs/`，随该次改动一起提交。
