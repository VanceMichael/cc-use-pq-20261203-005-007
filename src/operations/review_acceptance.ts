import { strict as assert } from "node:assert";
import type { Actor } from "../core/values.js";
import { digest } from "../core/values.js";
import { BookStore } from "../store/book.js";
import { runCommand } from "../service/commands.js";
import { roundDetail } from "../service/queries.js";
import { previewRound, buildRoundPlan } from "../review/rounds.js";
import { verifyBook } from "./verify.js";
import { byKind } from "./example.js";

/**
 * 独立复核轮端到端验收：
 * 同一班次 30 份北区回执中前 8 份共用同一证据摘要；督导先预览范围/配额/种子，
 * 开轮冻结 6 个常规抽签位并并入 8 个证据关联案（含重叠）。独立复核员维持其余
 * 结论，对重叠案开出补查单；原登记员提交补查回执，独立复核员确认覆盖；
 * 南区在北区复核未清时照常封存，北区办结后封存并发布，全程核验无异常。
 */
export async function reviewAcceptance() {
  const T0 = Date.UTC(2027, 0, 1, 0);
  const T1 = T0 + 2 * 3_600_000;
  let clock = T0 - 5_000;
  const store = new BookStore(":memory:", () => clock);
  let serial = 0;
  const cmd = <T = unknown>(
    command: string, actor: Actor, data: Record<string, unknown>, key?: string,
  ): { sequence: number; replayed: boolean; value: T } => {
    const result = runCommand(store, actor, {
      command,
      data: { campaign: "pq-review", ...data },
      key: key ?? "ra-" + (++serial),
    });
    return result as { sequence: number; replayed: boolean; value: T };
  };

  const supervisor: Actor = { id: "sup-1", role: "coordinator", districts: ["north", "south"] };
  const northField: Actor = { id: "runner-a", role: "enumerator", districts: ["north"] };
  const southField: Actor = { id: "runner-b", role: "enumerator", districts: ["south"] };
  const oldReviewer: Actor = { id: "checker-old", role: "reviewer", districts: ["north", "south"] };
  const independent: Actor = { id: "auditor-indep", role: "reviewer", districts: ["north"] };
  const publisher: Actor = { id: "pub-1", role: "publisher", districts: ["north", "south"] };

  try {
    const northTargets = Array.from({ length: 30 }, (_, i) => ({
      id: `n${String(i + 1).padStart(2, "0")}`, district: "north", kind: "household" as const,
      sector: "crop" as const, locator: `北区虚拟路点${i + 1}`,
    }));
    const southTargets = [
      { id: "s01", district: "south", kind: "committee" as const, sector: "support" as const, locator: "南区虚拟路点一" },
      { id: "s02", district: "south", kind: "committee" as const, sector: "support" as const, locator: "南区虚拟路点二" },
    ];

    cmd("campaign.open", supervisor, {
      id: "pq-review", label: "证据复用独立复核验收", opens: T0, closes: T1,
      districts: [{ id: "north", label: "北区" }, { id: "south", label: "南区" }],
    }, "ra-campaign");
    cmd("frame.import", supervisor, { id: "ra-imp-n", label: "北区现场清单", fromHash: digest("north-frame"), district: "north", rows: northTargets }, "ra-imp-n");
    cmd("frame.import", supervisor, { id: "ra-imp-s", label: "南区现场清单", fromHash: digest("south-frame"), district: "south", rows: southTargets }, "ra-imp-s");
    cmd("frame.seal", supervisor, {}, "ra-seal");
    cmd("form.publish", supervisor, { id: "ra-form", effectiveAt: T0, byKind }, "ra-form");
    cmd("shift.create", supervisor, { id: "ra-sh-n", district: "north", worker: "runner-a", start: T0, end: T1, capacity: 60 }, "ra-sh-n");
    cmd("shift.create", supervisor, { id: "ra-sh-s", district: "south", worker: "runner-b", start: T0, end: T1, capacity: 4 }, "ra-sh-s");
    for (const target of northTargets) {
      cmd("assignment.create", supervisor, { id: "ra-a-" + target.id, shift: "ra-sh-n", target: target.id }, "ra-asg-" + target.id);
    }
    for (const target of southTargets) {
      cmd("assignment.create", supervisor, { id: "ra-a-" + target.id, shift: "ra-sh-s", target: target.id }, "ra-asg-" + target.id);
    }

    clock = T0;
    const northPacket = cmd<{ packet: { id: string; digest: string } }>("packet.issue", northField,
      { id: "ra-pk-n", shift: "ra-sh-n", forTime: T0, targets: northTargets.map(t => t.id) }, "ra-pk-n").value.packet;
    const southPacket = cmd<{ packet: { id: string; digest: string } }>("packet.issue", southField,
      { id: "ra-pk-s", shift: "ra-sh-s", forTime: T0, targets: southTargets.map(t => t.id) }, "ra-pk-s").value.packet;

    clock = T0 + 1_000;
    const sharedEvidence = digest("pq-shared-evidence-007");
    const northUpload = cmd<{ items: { id: string; hash: string }[] }>("return.ingest", northField, {
      id: "ra-drop-n", packet: northPacket.id, packetHash: northPacket.digest,
      rows: northTargets.map((target, i) => ({
        id: "ra-r-" + target.id, target: target.id, observed: T0 + 1_000, outcome: "collected",
        answers: { areaSqm: 100 + i + 1 },
        evidence: i < 8 ? [sharedEvidence] : [digest("ra-ev-" + target.id)],
      })),
    }, "ra-drop-n").value;
    const southUpload = cmd<{ items: { id: string; hash: string }[] }>("return.ingest", southField, {
      id: "ra-drop-s", packet: southPacket.id, packetHash: southPacket.digest,
      rows: southTargets.map((target, i) => ({
        id: "ra-r-" + target.id, target: target.id, observed: T0 + 1_000, outcome: "collected",
        answers: { areaSqm: 1000 + i + 1, workers: 2 },
        evidence: [digest("ra-ev-" + target.id)],
      })),
    }, "ra-drop-s").value;

    for (const item of [...northUpload.items, ...southUpload.items]) {
      cmd("review.decide", oldReviewer, {
        id: "ra-dec-" + item.id, submission: item.id, hash: item.hash,
        result: "accept", reason: "片区审核已接受",
      }, "ra-dec-" + item.id);
    }
    clock = T1;

    // 开轮前在可复算规则下选定本轮公开随机依据：挑选一个同时产生常规、证据
    // 关联与重叠三类样本的种子；种子写入轮次后即冻结，开轮后不再更换或重抽。
    const planningState = store.read().state;
    const planningCampaign = planningState.directory.campaigns["pq-review"]!;
    const baseParams = { district: "north", quota: 6, includeEvidence: true, linkMin: 3 };
    let chosenSeed = "ra-public-seed-0";
    let chosenCategories: Record<string, number> | undefined;
    for (let k = 0; k < 500; k += 1) {
      const seed = `ra-public-seed-${k}`;
      const candidate = buildRoundPlan(planningState.records, planningState.review,
        planningState.roster, planningCampaign, { ...baseParams, seed });
      const categories = { routine: 0, evidence: 0, overlap: 0 };
      for (const sample of candidate.samples) {
        categories[sample.category] += 1;
      }
      if (categories.routine > 0 && categories.evidence > 0 && categories.overlap > 0) {
        chosenSeed = seed;
        chosenCategories = categories;
        break;
      }
    }
    assert.ok(chosenCategories, "应能找到覆盖三种圈选来源的种子");

    // 轮次开始前核对范围、配额及本轮使用的随机依据。
    const plan = {
      campaign: "pq-review", seed: chosenSeed,
      seedLabel: "验收公开随机依据", ...baseParams,
    };
    const preview = previewRound(store, supervisor, plan);
    const categories = {
      routine: preview.categories.routine!,
      evidence: preview.categories.evidence!,
      overlap: preview.categories.overlap!,
    };
    assert.equal(preview.frameSize, 30);
    assert.equal(preview.clusters.length, 1);
    assert.equal(preview.clusters[0]!.size, 8);
    assert.deepEqual(categories, chosenCategories);
    assert.equal(categories.routine + categories.evidence + categories.overlap,
      preview.samples.length);
    assert.ok(categories.overlap >= 1);

    // 用预览摘要开轮，计划被篡改会被拒绝。
    assert.throws(() => cmd("review-round.open", supervisor, {
      id: "ra-rr-bad", ...plan, quota: 5, planHash: preview.planHash,
    }, "ra-open-bad"), { code: "PLAN_CHANGED" });
    const round = cmd<{ id: string; items: { id: string; category: string; submission: string }[] }>(
      "review-round.open", supervisor, { id: "ra-rr-007", ...plan, planHash: preview.planHash, label: "证据复用专项复核" },
      "ra-open").value;
    assert.equal(round.items.length, preview.samples.length);
    const persisted = store.read().state.rounds.rounds["ra-rr-007"]!;
    assert.equal(persisted.manifest.basis.routine.length, 6);
    assert.deepEqual(persisted.manifest.basis.routine,
      preview.basis.routine, "开轮抽签必须与核对过的预览一致");

    // 北区复核未清时，南区照常封存。
    const southClosure = cmd<{ id: string }>("district.close", supervisor,
      { id: "ra-close-s", district: "south" }, "ra-close-s").value;
    assert.equal(southClosure.id, "ra-close-s");

    // 原审核员不能关闭自己参与的案子。
    const overlap = persisted.items.find(item => item.category === "overlap")!;
    assert.throws(() => cmd("review-round.uphold", oldReviewer, {
      id: "ra-bad-up", round: "ra-rr-007", item: overlap.id, note: "本人原审",
    }, "ra-bad-up"), { code: "ROUND_INDEPENDENCE" });
    // 登记员身份即使带复核角色也不行。
    assert.throws(() => cmd("review-round.uphold", { ...northField, role: "reviewer" }, {
      id: "ra-bad-up2", round: "ra-rr-007", item: overlap.id, note: "本人原填",
    }, "ra-bad-up2"), { code: "ROUND_INDEPENDENCE" });

    // 对重叠案开一次补查；同案再次开单被拒（两种理由不重复开补查）。
    const order = cmd<{ id: string; registrar: string }>("review-round.supplement", independent, {
      id: "ra-so-1", round: "ra-rr-007", item: overlap.id,
      reason: "证据摘要与同班八案相同，需实地补查面积并留新凭证",
    }, "ra-so-1").value;
    assert.equal(order.registrar, "runner-a");
    assert.throws(() => cmd("review-round.supplement", independent, {
      id: "ra-so-2", round: "ra-rr-007", item: overlap.id, reason: "重复补查",
    }, "ra-so-2"), { code: "ITEM_STATE" });
    // 其他区登记员不能提交该补查。
    assert.throws(() => cmd("review-supplement.ingest", southField, {
      id: "ra-sr-bad", order: "ra-so-1", observed: T1 + 3_000, outcome: "collected",
      evidence: [digest("bad")], answers: { areaSqm: 1 },
    }, "ra-sr-bad"), { code: "DISTRICT" });

    clock = T1 + 3_600_000;
    const originalArea = store.read().state.records.entries[overlap.submission]!.answers.areaSqm!;
    const receipt = cmd<{ id: string; hash: string }>("review-supplement.ingest", northField, {
      id: "ra-sr-1", order: "ra-so-1", observed: T1 + 3_000_000, outcome: "collected",
      evidence: [digest("ra-supplement-evidence-" + overlap.submission)],
      answers: { areaSqm: 999 },
    }, "ra-sr-1").value;
    assert.ok(receipt.hash);

    // 补查未确认前，北区封存被闸门拦住。
    assert.throws(() => cmd("district.close", supervisor, { id: "ra-close-n-early", district: "north" },
      "ra-close-n-early"), { code: "REVIEW_ROUND_OPEN" });

    const confirmation = cmd<{ conclusion: { hash: string } }>("review-round.confirm", independent, {
      id: "ra-cf-1", round: "ra-rr-007", item: overlap.id,
      note: "补查回执与现场一致，确认以补查数据覆盖原结论", evidence: digest("ra-confirm-ev"),
    }, "ra-cf-1").value;
    assert.ok(confirmation.conclusion.hash);

    // 其余样本全部由独立复核员维持旧结论。
    let upheld = 0;
    for (const item of store.read().state.rounds.rounds["ra-rr-007"]!.items) {
      if (item.status !== "open") {
        continue;
      }
      upheld += 1;
      cmd("review-round.uphold", independent, {
        id: "ra-up-" + item.id, round: "ra-rr-007", item: item.id, note: "独立复核，维持原结论",
      }, "ra-up-" + item.id);
    }
    assert.equal(upheld, round.items.length - 1, "除补查覆盖案外其余样本均维持");

    // 轮次办结是督导动作；复核员无权办结。
    assert.throws(() => cmd("review-round.close", independent, { round: "ra-rr-007" }, "ra-close-rr-bad"),
      { code: "ROLE" });
    const closedRound = cmd<{ status: string; items: number }>("review-round.close", supervisor,
      { round: "ra-rr-007", note: "13 个样本全部终局" }, "ra-close-rr").value;
    assert.equal(closedRound.status, "closed");

    clock = T1 + 4_000_000;
    const northClosure = cmd<{ id: string; rounds: { round: string; manifest: string; items: number }[] }>(
      "district.close", supervisor, { id: "ra-close-n", district: "north" }, "ra-close-n").value;
    assert.equal(northClosure.id, "ra-close-n");
    assert.equal(northClosure.rounds.length, 1);
    assert.equal(northClosure.rounds[0]!.items, round.items.length);

    const release = cmd<{ id: string; totals: { count: number; sums: { areaSqm: number } } }>(
      "release.publish", publisher, { id: "ra-rel-1", label: "复核后合成发布件" }, "ra-rel").value;
    assert.equal(release.totals.count, 32);
    // 北区原面积合计 101..130=3465；重叠案原面积被 999 覆盖；南区 1001+1002。
    assert.equal(release.totals.sums.areaSqm, 3465 - originalArea + 999 + 2003);

    const state = store.read().state;
    assert.deepEqual(verifyBook(state), []);
    const detail = roundDetail(store, independent, "pq-review", "ra-rr-007");
    assert.deepEqual(detail.checks, { manifest: true, draw: true, clusters: true, workflow: true, ok: true });
    const northSeal = state.publications.closures["ra-close-n"]!;
    const overriddenCoverage = northSeal.coverage.find(row => row.target === overlap.target)!;
    assert.equal(overriddenCoverage.answers.areaSqm, 999);
    assert.equal(overriddenCoverage.audit?.disposition, "override");
    assert.equal(northSeal.rounds[0]!.items.find(ref => ref.item === overlap.id)!.adoptedSubmission,
      receipt.id);

    return {
      复核轮: "ra-rr-007",
      抽样范围回执: 30,
      常规配额: 6,
      随机依据: plan.seed,
      证据簇数: preview.clusters.length,
      证据关联案: preview.clusters[0]!.size,
      样本总数: round.items.length,
      常规抽中: categories.routine,
      受关联证据影响: categories.evidence,
      两者重叠: categories.overlap,
      补查单: order.id,
      覆盖采用回执: receipt.id,
      维持旧结论样本: upheld,
      南北区均封存: true,
      发布对象数: release.totals.count,
      面积合计: release.totals.sums.areaSqm,
      事后复算全部通过: detail.checks.ok,
      台账核验问题: verifyBook(state).length,
    };
  } finally {
    store.close();
  }
}
