# 农业现场登记台账

清查协调员导入分区名录、留存来源凭单和分配登记任务。登记员领取离线工作包，回来后上送现场回执。审核员按现场回执逐项核对，协调员处理未结的现场异常。登记期结束后按区封存，发布员汇总成可复核的发布件。

服务只读取本机台账。演示对象、地点、指标和凭证全部为合成数据。名录填写现场定位的代号即可，示例无需姓名、电话、身份证号或真实地理坐标。凭证只记录摘要，文件本体由登记单位保管。

## 运行

需要 Node.js 22.16 或以上版本。按锁文件准备开发依赖后，使用以下入口：

```sh
npm run build
npm test
npm run acceptance
npm run acceptance:review
PORT=3030 npm start -- ./field.sqlite
```

`npm run acceptance` 办理基础台账的端到端流程；`npm run acceptance:review` 另跑“证据集中复用 + 常规抽样 + 独立补查覆盖 + 跨区并行封存”的复核轮验收。

验收在本机临时服务中实际办理缺项退回、离线上送、审核、两个区域封存和汇总。正式服务只监听回环地址，参数可指定台账路径和端口，也支持通过 `PORT` 设置端口。SQLite 保存当前状态、写请求回执及操作编号。用 `node --disable-warning=ExperimentalWarning dist/src/cli.js verify ./field.sqlite` 可核对来源摘要和各阶段引用。生产高并发部署前要评估整体台账大小与一次提交时的读写开销。

## 本机服务契约

业务请求通过可信本机调用端发起。角色分为 `coordinator`、`enumerator`、`reviewer`、`publisher`，另为封存前独立复核的督导增设 `supervisor` 角色：它只能办理复核轮的预览、开轮、办结与轮次查询（与 `coordinator` 在复核轮域同权），样本结论仍须由与原案无关的 `reviewer` 作出。接入网关时由网关认证并设置 `X-Census-User`、`X-Census-Role`、`X-Census-Districts`，客户端原始同名头应被覆盖。`GET /health` 无需业务身份。

办理接口为 `POST /commands`，JSON 字段为 `command`、`data`、`key` 和可选的 `expected` 序号。重发相同请求号、相同数据和同一权限范围可读回原回执，换成不同业务请求要用新的号。每个成功写入占用一个全局递增序号，失败请求不占序号。

- `campaign.open` 输入批次编号、名称、登记起止时间和区划。随后 `frame.import` 以区域为单位登记 `id,district,label,fromHash,rows`，`rows` 每项带 `id,district,kind,sector,locator`。全部区域导入后，`frame.seal` 冻结名录。在新系统中所有对象号码都是批次内唯一号码。
- `form.publish` 为登记对象类型配置字段及版本生效时刻。对象类型为 `household`、`enterprise`、`committee`、`township`。指标为 `areaSqm`、`headCount`、`workers`。每条指标配置包含 `metric,label,min,max,required`，其中前者用于实际回传键名。
- `shift.create` 登记班次、区域、人员与上限。可通过 `assignment.create` 派工，或先 `POST /assignment-preview` 检查多对象和班次，再用预览的摘要执行 `assignment.batch`。撤回有待审核回执的派工前，应先处理原回执。
- `packet.issue` 以 `id,shift,forTime,targets` 领取离线工作包。`return.ingest` 以 `id,packet,packetHash,rows` 上传，任何一行不合法都不入库。行需有 `id,target,observed,outcome,evidence`，可报 `collected`、`absent`、`refused` 或 `outside-scope`。填报带 `answers`，未填报说明 `reason`。现场采集取该时刻生效的表，宽限到现场结束后两天。介于两个版本的离线采集分别使用相应工作包。
- `review.decide` 以 `id,submission,hash,result,reason` 接受或退回回执。认定范围外需附独立凭证摘要 `evidence`。同一派工的复访在新行填写 `replaces`，已退回旧回执可查看。
- 独立复核轮在封存前按区办理，详见下文“独立复核轮”一节：`POST /review-round-preview` 先核对范围/配额/随机依据；`review-round.open` 冻结样本开轮；`review-round.uphold` 维持旧结论；`review-round.supplement` 开实地补查单；`review-supplement.ingest` 由原登记员提交补查回执；`review-round.confirm` 确认补查并形成唯一覆盖结论；`review-round.close` 由督导办结轮次。兼容别名：`review-round.create|start`、`review-round.conclude|resolve|decide`、`review-round.open-supplement`、`review-round.confirm-supplement`、`review-round.finish|complete`、`review-supplement.submit|supplement.ingest`，以及整套 `audit-round.open|create|start|uphold|supplement|confirm|close` 与 `audit-supplement.ingest`；查询另有 `/audit-rounds/{district}`、`/audit-round/{roundId}` 与 `POST /audit-round-preview`。
- `incident.open`、`incident.claim`、`incident.note`、`incident.resolve` 用于现场异常。接手有截止时间，未结案件阻止对应区域封存。提供手工处理说明，坐标或来访事实仍须由正常登记和审核提交。
- 全区对象有接受回执、现场异常办结且登记期结束才可 `district.close`。所有区域封存后，`release.publish` 产生一次发布。小计保留各类访问结果和每个指标有效数，未采集以空白表示，实际零值保留为零。

查询以 `/campaigns/{campaign}` 开头。用 `/district/{district}`、`/monitor/{district}`、`/tasks`、`/review/{district}` 查看分区进度、临期待办和审核队列。用 `/target/{id}`、`/return/{id}`、`/events` 查看可授权材料和操作记录。用 `/intakes/{district}`、`/assignment-batches/{district}`、`/incidents/{district}` 追溯来源与处置。班次或审核期间汇总由 `/attendance/{district}`、`/review-report/{district}` 提供。用 `/release/{id}`、`/release/{id}/verify`、`/export/{id}`、`/provenance/{id}/{district}` 查看汇总、校验、CSV 和有权查看的分区出处。复核轮用 `/review-rounds/{district}`（轮次清单与分类计数）、`/review-round/{roundId}`（冻结清单、完整抽签键、条目变更与事后复算 `checks`）、`/review-tasks`（登记员本人的补查任务）查询；`/district/{district}` 响应中的 `reviewRounds` 汇总各轮状态。时间均为毫秒时间戳，区间左闭右开。

## 独立复核轮（封存前抽样复核）

片区审核通过后，督导（`coordinator` 或专用 `supervisor` 角色）可在封存前按区开一轮独立复核。轮次是分区的、只增不删的记录；一个区同一时刻只允许一个活动轮，轮次没有“取消整轮”操作，未终局的条目不能靠作废轮次清除。

**抽样范围与随机依据。** 开轮范围是开轮瞬间该区全部 `accepted` 且有匹配 `accept` 决定的原回执，每条冻结 `{回执号, 回执摘要, 对象, 班次, 派工, 原登记员, 原审核员, 接受决定, 证据摘要}`，清单整体计算 `frameHash`。常规抽样规则 `field-census-sha256-draw-v1` 公开可复算：对每份范围回执计算 `sha256({alg, seed, submission, returnHash})`，按十六进制键升序取前 `quota` 份；轮次保存种子 `seed`（可附 `seedLabel` 说明其公开来源）、配额、全部成员的排序键 `draw` 与中选顺序。`POST /review-round-preview` 用相同输入返回范围、配额、种子、证据簇、样本和 `planHash`，供开轮前核对；`review-round.open` 可带 `planHash`，计划与预览不一致即拒绝（`PLAN_CHANGED`）。开轮后即使又有审核通过、登记员重试复访或名录凭单被重新读取，本轮清单与抽签结果也不变化；这些新状态只影响下一轮的范围。

**证据集中复用与三种圈选来源。** 规则 `shared-evidence-min-v1` 把同一证据摘要被不少于 `linkMin`（默认 3）份范围回执共用的情况归为证据簇，记录证据摘要、簇大小、成员与涉及班次。开轮请求 `includeEvidence:true` 时把簇内全部回执并入复核；每个样本带 `reasons` 与 `category`：

- `routine`：仅常规抽签中选（常规抽中）；
- `evidence`：仅因证据关联簇并入（受关联证据影响）；
- `overlap`：两种理由同时圈中（两者重叠）。

样本按回执号去重合并：同一回执无论被几种理由圈中，轮内只有一个条目、只对应一张补查单，不会给登记员重复派同一次补查。预览和轮次查询都返回三类计数；`/review-round/{id}` 的 `checks` 与 `verify` 命令会重算清单哈希、抽签、证据簇和结论哈希。

**办理与独立性。** 条目由 `reviewer` 角色办理，但关闭结论的人必须既不是该回执的原登记员（`entry.agent`），也不是原接受决定的审核员（`decision.stamp.who`），否则 `ROUND_INDEPENDENCE`（403）。独立复核员对每条样本二选一：

1. `review-round.uphold`：记录维持旧结论（说明、可选复核凭证），原回执与原决定继续作为采用依据；
2. `review-round.supplement`：开出补查单（`id,round,item,reason`，可选 `deadline`），指定原登记员；原登记员经 `review-supplement.ingest` 沿原案提交补查回执（`id,order,observed,outcome,evidence,answers`，仍按采集时刻生效表校验、凭证摘要去重、未填报不得带指标），补查回执独立哈希并挂在原对象历史与 `/target/{id}` 中。

补查回执提交后，独立复核员用 `review-round.confirm` 确认，生成 `kind:"override"` 的结论（引用补查回执号与摘要）；该结论是本案唯一覆盖结论：封存覆盖改用补查回执的结果与指标，原回执、原接受决定和全部过程仍保留并被哈希引用。所有条目终局后，督导用 `review-round.close` 办结轮次（复核员调用返回 `ROLE`）。

**封存闸门与跨区并行。** `district.close` 先查 `reviewGate`：本区存在任何未终局条目即返回 `REVIEW_ROUND_OPEN`，不能先拿旧结果封存；现场异常闸门照旧。复核轮按区隔离，北区在办补查时南区可正常审核、办结并封存。封存凭据的 `rounds` 字段保存每轮的轮次号、清单哈希、整轮状态哈希与逐条引用（条目、来源类别、处置、结论哈希、最终采用回执号/摘要）；`coverage[].audit` 保存对应轮次、条目、类别、处置与覆盖回执引用。`/provenance/{release}/{district}` 一并返回 `reviews`。`node dist/src/cli.js verify ./field.sqlite` 会校验轮次清单/抽签/簇/结论/补查哈希及封存引用链；封存后轮次与回执全部被 `DISTRICT_CLOSED` 保护，不能再写。
