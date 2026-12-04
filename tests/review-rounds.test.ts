import test from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { BookStore } from "../src/store/book.js";
import { runCommand } from "../src/service/commands.js";
import { serve } from "../src/http/server.js";
import { digest } from "../src/core/values.js";
import { byKind } from "../src/operations/example.js";
import { verifyBook } from "../src/operations/verify.js";
import { reviewAcceptance } from "../src/operations/review_acceptance.js";
import {
  buildRoundPlan, previewRound,
} from "../src/review/rounds.js";
import type { PlanParams } from "../src/review/rounds.js";
import { roundDetail, roundList, reviewTasks, targetHistory } from "../src/service/queries.js";
import type { Actor } from "../src/core/values.js";
import type { Commit } from "../src/store/book.js";

const T0 = Date.UTC(2027, 0, 1, 0);
const T1 = T0 + 2 * 3_600_000;
const CAMPAIGN = "audit-world";
const NORTH = "north";
const SOUTH = "south";
const SHARED = digest("audit-shared-evidence-007");

const actors = {
  sup: { id: "sup-1", role: "coordinator", districts: [NORTH, SOUTH] } as Actor,
  runnerA: { id: "runner-a", role: "enumerator", districts: [NORTH] } as Actor,
  runnerB: { id: "runner-b", role: "enumerator", districts: [SOUTH] } as Actor,
  checker: { id: "checker-old", role: "reviewer", districts: [NORTH, SOUTH] } as Actor,
  auditor: { id: "auditor-indep", role: "reviewer", districts: [NORTH] } as Actor,
  publisher: { id: "pub-1", role: "publisher", districts: [NORTH, SOUTH] } as Actor,
};

interface WorldOptions {
  northCount?: number;
  clusterSize?: number;
  southCount?: number;
  pending?: string[];
  unreturned?: string[];
}
interface World {
  db: BookStore;
  clock: () => number;
  setClock: (value: number) => void;
  call: <T = unknown>(command: string, actor: Actor, data: Record<string, unknown>, key?: string) => Commit & { value: T };
  northIds: string[];
  southIds: string[];
  northItems: { id: string; hash: string; target: string }[];
  southItems: { id: string; hash: string; target: string }[];
  shared: string;
  close: () => void;
}

function makeWorld(options: WorldOptions = {}): World {
  const northCount = options.northCount ?? 10;
  const clusterSize = options.clusterSize ?? 4;
  const southCount = options.southCount ?? 2;
  const pending = new Set(options.pending ?? []);
  const unreturned = new Set(options.unreturned ?? []);
  let currentClock = T0 - 5_000;
  const db = new BookStore(":memory:", () => currentClock);
  let serial = 0;
  const call = <T = unknown>(command: string, actor: Actor, data: Record<string, unknown>, key?: string) =>
    runCommand(db, actor, {
      command,
      data: { campaign: CAMPAIGN, ...data },
      key: key ?? "w-" + (++serial),
    }) as Commit & { value: T };

  const northIds = Array.from({ length: northCount }, (_, i) => `n${String(i + 1).padStart(2, "0")}`);
  const southIds = Array.from({ length: southCount }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);

  call("campaign.open", actors.sup, {
    id: CAMPAIGN, label: "复核测试批次", opens: T0, closes: T1,
    districts: [{ id: NORTH, label: "北区" }, { id: SOUTH, label: "南区" }],
  }, "w-campaign");
  call("frame.import", actors.sup, {
    id: "w-imp-n", label: "北清单", fromHash: digest("north"), district: NORTH,
    rows: northIds.map((id, i) => ({ id, district: NORTH, kind: "household", sector: "crop", locator: `北点${i + 1}` })),
  }, "w-imp-n");
  call("frame.import", actors.sup, {
    id: "w-imp-s", label: "南清单", fromHash: digest("south"), district: SOUTH,
    rows: southIds.map((id, i) => ({ id, district: SOUTH, kind: "committee", sector: "support", locator: `南点${i + 1}` })),
  }, "w-imp-s");
  call("frame.seal", actors.sup, {}, "w-seal");
  call("form.publish", actors.sup, { id: "w-form", effectiveAt: T0, byKind }, "w-form");
  call("shift.create", actors.sup, { id: "w-sh-n", district: NORTH, worker: "runner-a", start: T0, end: T1, capacity: 200 }, "w-sh-n");
  call("shift.create", actors.sup, { id: "w-sh-s", district: SOUTH, worker: "runner-b", start: T0, end: T1, capacity: 50 }, "w-sh-s");
  for (const id of northIds) {
    call("assignment.create", actors.sup, { id: "w-a-" + id, shift: "w-sh-n", target: id }, "w-asg-" + id);
  }
  for (const id of southIds) {
    call("assignment.create", actors.sup, { id: "w-a-" + id, shift: "w-sh-s", target: id }, "w-asg-" + id);
  }

  currentClock = T0;
  const northPacket = call<{ packet: { id: string; digest: string } }>("packet.issue", actors.runnerA, {
    id: "w-pk-n", shift: "w-sh-n", forTime: T0, targets: northIds,
  }, "w-pk-n").value.packet;
  const southPacket = call<{ packet: { id: string; digest: string } }>("packet.issue", actors.runnerB, {
    id: "w-pk-s", shift: "w-sh-s", forTime: T0, targets: southIds,
  }, "w-pk-s").value.packet;

  currentClock = T0 + 1_000;
  const northRows = northIds
    .filter(id => !unreturned.has(id))
    .map((id, i) => {
      const index = northIds.indexOf(id);
      return {
        id: "w-r-" + id, target: id, observed: T0 + 1_000, outcome: "collected" as const,
        answers: { areaSqm: 100 + index + 1 },
        evidence: index < clusterSize ? [SHARED] : [digest("w-ev-" + id)],
      };
    });
  const northUpload = call<{ items: { id: string; hash: string; target: string }[] }>("return.ingest", actors.runnerA, {
    id: "w-drop-n", packet: northPacket.id, packetHash: northPacket.digest, rows: northRows,
  }, "w-drop-n").value;
  const southUpload = call<{ items: { id: string; hash: string; target: string }[] }>("return.ingest", actors.runnerB, {
    id: "w-drop-s", packet: southPacket.id, packetHash: southPacket.digest,
    rows: southIds.map((id, i) => ({
      id: "w-r-" + id, target: id, observed: T0 + 1_000, outcome: "collected" as const,
      answers: { areaSqm: 1000 + i + 1, workers: 2 }, evidence: [digest("w-ev-" + id)],
    })),
  }, "w-drop-s").value;

  for (const item of [...northUpload.items, ...southUpload.items]) {
    if (pending.has(item.id)) {
      continue;
    }
    call("review.decide", actors.checker, {
      id: "w-dec-" + item.id, submission: item.id, hash: item.hash, result: "accept", reason: "片区审核通过",
    }, "w-dec-" + item.id);
  }
  currentClock = T1;

  return {
    db,
    clock: () => currentClock,
    setClock: value => { currentClock = value; },
    call,
    northIds,
    southIds,
    northItems: northUpload.items,
    southItems: southUpload.items,
    shared: SHARED,
    close: () => db.close(),
  };
}

interface CategoryCounts { routine: number; evidence: number; overlap: number }
function findSeed(
  world: World, params: Omit<PlanParams, "seed">,
  predicate: (categories: CategoryCounts) => boolean,
): string {
  const state = world.db.read().state;
  const campaign = state.directory.campaigns[CAMPAIGN]!;
  for (let k = 0; k < 500; k += 1) {
    const seed = `test-seed-${k}`;
    const plan = buildRoundPlan(state.records, state.review, state.roster, campaign, { ...params, seed });
    const categories: CategoryCounts = { routine: 0, evidence: 0, overlap: 0 };
    for (const sample of plan.samples) {
      categories[sample.category] += 1;
    }
    if (predicate(categories)) {
      return seed;
    }
  }
  throw new Error("未找到满足条件的种子");
}

test("预览核对范围配额随机依据，开轮冻结样本，之后审核/重读/新通过都不改轮次", t => {
  const world = makeWorld({ northCount: 28, clusterSize: 6, pending: ["w-r-n27"], unreturned: ["n28"] });
  t.after(() => world.close());

  // 开轮范围只有 26 份已确认回执（n27 待审、n28 无回执）。
  const seed = findSeed(world, { district: NORTH, quota: 8, includeEvidence: true, linkMin: 3 },
    cats => cats.overlap >= 1);
  const params = { campaign: CAMPAIGN, district: NORTH, seed, quota: 8, includeEvidence: true, linkMin: 3 };
  const preview = previewRound(world.db, actors.sup, params);
  assert.equal(preview.frameSize, 26);
  assert.equal(preview.clusters[0]?.size, 6);
  assert.equal(preview.basis.algorithm, "field-census-sha256-draw-v1");
  // 预览给出完整抽签排序键，可独立复算。
  assert.equal(preview.basis.draw.length, 26);
  assert.equal(preview.basis.routine.length, 8);

  const opened = world.call<{ id: string }>(
    "review-round.open", actors.sup, { id: "rr-freeze", ...params, planHash: preview.planHash }, "open-freeze");
  assert.equal(opened.replayed, false);
  const round = world.db.read().state.rounds.rounds["rr-freeze"]!;
  assert.equal(round.manifest.basis.routine.join(","), preview.basis.routine.join(","));
  const frozenItems = round.items.map(i => i.id + ":" + i.submission + ":" + i.category).sort();

  // 同一请求号重放读回原轮次，不产生第二条。
  const replay = world.call("review-round.open", actors.sup,
    { id: "rr-freeze", ...params, planHash: preview.planHash }, "open-freeze");
  assert.equal(replay.replayed, true);
  assert.equal(Object.keys(world.db.read().state.rounds.rounds).length, 1);

  // 漂移：n27 此时审核通过；名录凭单被重新读取；再次预览范围已变。
  const pendingItem = world.northItems.find(item => item.id === "w-r-n27")!;
  world.call("review.decide", actors.checker, {
    id: "w-dec-w-r-n27", submission: pendingItem.id, hash: pendingItem.hash,
    result: "accept", reason: "开轮后才通过",
  }, "dec-n27-late");
  const latePreview = previewRound(world.db, actors.sup, params);
  assert.equal(latePreview.frameSize, 27);
  assert.notEqual(latePreview.planHash, preview.planHash);

  // 已开轮次保持冻结。
  const after = world.db.read().state.rounds.rounds["rr-freeze"]!;
  assert.equal(after.manifest.basis.frameSize, 26);
  assert.deepEqual(after.items.map(i => i.id + ":" + i.submission + ":" + i.category).sort(), frozenItems);
  assert.equal(after.manifest.basis.routine.join(","), preview.basis.routine.join(","));

  // 同区存在活动轮时不能再开一轮（不能靠另起一轮重抽）。
  assert.throws(() => world.call("review-round.open", actors.sup,
    { id: "rr-second", ...params, quota: 4 }, "open-second"), { code: "ROUND_ACTIVE" });

  // 配额/范围/种子输入校验（配额上界先经输入校验，超过范围再经计划校验）。
  assert.throws(() => previewRound(world.db, actors.sup,
    { campaign: CAMPAIGN, district: NORTH, seed, quota: 500, includeEvidence: false }),
    { code: "QUOTA_RANGE" });
  assert.throws(() => previewRound(world.db, actors.sup,
    { campaign: CAMPAIGN, district: SOUTH, seed, quota: 500, includeEvidence: false }),
    { code: "QUOTA_RANGE" });
  assert.throws(() => previewRound(world.db, actors.sup,
    { campaign: CAMPAIGN, district: NORTH, seed: "坏种子 含空格", quota: 1, includeEvidence: false }),
    { code: "INPUT" });
});

test("三种圈选来源分类正确，重叠案只有一个条目且只开一张补查单", t => {
  const world = makeWorld({ northCount: 12, clusterSize: 5 });
  t.after(() => world.close());
  const seed = findSeed(world, { district: NORTH, quota: 6, includeEvidence: true, linkMin: 3 },
    cats => cats.routine > 0 && cats.evidence > 0 && cats.overlap > 0);
  const params = { campaign: CAMPAIGN, district: NORTH, seed, quota: 6, includeEvidence: true, linkMin: 3 };
  const plan = buildRoundPlan(world.db.read().state.records, world.db.read().state.review,
    world.db.read().state.roster, world.db.read().state.directory.campaigns[CAMPAIGN]!,
    { ...params });
  world.call("review-round.open", actors.sup, { id: "rr-channels", ...params }, "open-ch");
  const round = world.db.read().state.rounds.rounds["rr-channels"]!;

  // 条目与计划一一对应，回执号唯一（两种理由合并为同一条）。
  assert.equal(round.items.length, plan.samples.length);
  const submissions = round.items.map(i => i.submission);
  assert.equal(new Set(submissions).size, submissions.length);

  const routineSet = new Set(round.manifest.basis.routine);
  const linkedSet = new Set(round.manifest.clusters.flatMap(c => c.members));
  for (const item of round.items) {
    const inRoutine = routineSet.has(item.submission);
    const inLinked = linkedSet.has(item.submission);
    const expectedCategory = inRoutine && inLinked ? "overlap" : inRoutine ? "routine" : "evidence";
    assert.equal(item.category, expectedCategory);
    assert.deepEqual([...item.reasons].sort(),
      [inRoutine ? "routine" : null, inLinked ? "evidence" : null].filter(Boolean).sort());
  }
  assert.ok(round.items.some(i => i.category === "overlap"));
  assert.ok(round.items.some(i => i.category === "routine"));
  assert.ok(round.items.some(i => i.category === "evidence"));

  // 证据阈值提高到不可能命中时，簇为空；关闭关联纳入时只剩常规样本。
  const high = previewRound(world.db, actors.sup,
    { ...params, seed: seed + "-x", linkMin: 50 });
  assert.equal(high.clusters.length, 0);
  const routineOnly = previewRound(world.db, actors.sup,
    { ...params, seed: seed + "-y", includeEvidence: false });
  assert.ok(routineOnly.samples.every(s => s.category === "routine"));
  assert.equal(routineOnly.samples.length, 6);

  // 对重叠案开补查：成功一次，重复开单被拒，且全轮只有一张单。
  const overlap = round.items.find(i => i.category === "overlap")!;
  world.call("review-round.supplement", actors.auditor, {
    id: "so-dup-1", round: "rr-channels", item: overlap.id, reason: "关联证据集中，实地补查",
  }, "so-dup-1");
  assert.throws(() => world.call("review-round.supplement", actors.auditor, {
    id: "so-dup-2", round: "rr-channels", item: overlap.id, reason: "再开一次",
  }, "so-dup-2"), { code: "ITEM_STATE" });
  const orders = Object.values(world.db.read().state.rounds.rounds)
    .flatMap(r => r.items).filter(i => i.supplement && i.submission === overlap.submission);
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.supplement!.id, "so-dup-1");
});

test("独立关闭权限、补查覆盖、封存闸门、跨区并行与封存回查全链路", t => {
  const world = makeWorld({ northCount: 10, clusterSize: 4, southCount: 2 });
  t.after(() => world.close());
  // 配额等于范围时，簇成员必为重叠，确定性地拿到重叠案。
  const params = { campaign: CAMPAIGN, district: NORTH, seed: "fixed-full-quota", quota: 10, includeEvidence: true, linkMin: 3 };
  const preview = previewRound(world.db, actors.sup, params);
  assert.ok(preview.samples.some(s => s.category === "overlap"));
  world.call("review-round.open", actors.sup, { id: "rr-full", ...params, planHash: preview.planHash }, "open-full");

  // 有未清复核时北区不能封存；南区可照常封存。
  world.setClock(T1);
  assert.throws(() => world.call("district.close", actors.sup, { id: "close-n-blocked", district: NORTH }, "cn-block"),
    { code: "REVIEW_ROUND_OPEN" });
  const south = world.call<{ id: string }>("district.close", actors.sup, { id: "close-s", district: SOUTH }, "close-s").value;
  assert.equal(south.id, "close-s");

  const round0 = world.db.read().state.rounds.rounds["rr-full"]!;
  const overlap = round0.items.find(i => i.category === "overlap")!;

  // 原审核员与原登记员（即使持复核角色）都不能关闭自己参与的案。
  assert.throws(() => world.call("review-round.uphold", actors.checker, {
    id: "up-self-reviewer", round: "rr-full", item: overlap.id, note: "我原审的",
  }, "up-sr"), { code: "ROUND_INDEPENDENCE" });
  assert.throws(() => world.call("review-round.uphold", { ...actors.runnerA, role: "reviewer" }, {
    id: "up-self-registrar", round: "rr-full", item: overlap.id, note: "我原填的",
  }, "up-sr2"), { code: "ROUND_INDEPENDENCE" });
  // 非授权角色不能办复核结论。
  assert.throws(() => world.call("review-round.uphold", actors.runnerB, {
    id: "up-role", round: "rr-full", item: overlap.id, note: "角色不对",
  }, "up-role"), { code: "ROLE" });

  // 独立复核员提出补查。
  world.call("review-round.supplement", actors.auditor, {
    id: "so-full", round: "rr-full", item: overlap.id, reason: "证据复用，补查面积", deadline: T1 + 86_400_000,
  }, "so-full");
  // 补查只能由原登记员提交；南区登记员越区被拒。
  assert.throws(() => world.call("review-supplement.ingest", actors.runnerB, {
    id: "sr-wrong", order: "so-full", observed: T1 + 1_000, outcome: "collected",
    evidence: [digest("wrong")], answers: { areaSqm: 1 },
  }, "sr-wrong"), { code: "DISTRICT" });
  world.setClock(T1 + 3_600_000);
  const supplement = world.call<{ id: string; hash: string }>("review-supplement.ingest", actors.runnerA, {
    id: "sr-full", order: "so-full", observed: T1 + 3_000_000, outcome: "collected",
    evidence: [digest("supplement-ev-" + overlap.submission)], answers: { areaSqm: 999 },
  }, "sr-full").value;

  // 补查回执沿原案历史可查（审核员与登记员视角都能看到）。
  const historyReviewer = targetHistory(world.db, actors.checker, CAMPAIGN, overlap.target);
  assert.equal(historyReviewer.supplements.length, 1);
  assert.equal(historyReviewer.supplements[0]!.receipt.id, "sr-full");
  const historyRegistrar = targetHistory(world.db, actors.runnerA, CAMPAIGN, overlap.target);
  assert.equal(historyRegistrar.supplements.length, 1);
  const tasks = reviewTasks(world.db, actors.runnerA, CAMPAIGN);
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.tasks[0]!.order.id, "so-full");

  // 确认前封存仍被拦。
  assert.throws(() => world.call("district.close", actors.sup, { id: "close-n-blocked-2", district: NORTH }, "cn-block2"),
    { code: "REVIEW_ROUND_OPEN" });

  // 独立复核员确认补查，形成唯一覆盖结论。
  const confirmed = world.call<{ conclusion: { id: string; hash: string; kind: string } }>("review-round.confirm", actors.auditor, {
    id: "cf-full", round: "rr-full", item: overlap.id, note: "采纳补查", evidence: digest("confirm-ev"),
  }, "cf-full").value;
  assert.equal(confirmed.conclusion.kind, "override");

  // 其余条目维持旧结论。
  let upheld = 0;
  for (const item of world.db.read().state.rounds.rounds["rr-full"]!.items) {
    if (item.status !== "open") {
      continue;
    }
    upheld += 1;
    world.call("review-round.uphold", actors.auditor, {
      id: "up-full-" + item.id, round: "rr-full", item: item.id, note: "维持",
    }, "up-full-" + item.id);
  }
  assert.equal(upheld, 9);

  // 复核员不能办结轮次；督导办结。
  assert.throws(() => world.call("review-round.close", actors.auditor, { round: "rr-full" }, "close-rr-role"),
    { code: "ROLE" });
  const closed = world.call<{ status: string }>("review-round.close", actors.sup,
    { round: "rr-full" }, "close-rr").value;
  assert.equal(closed.status, "closed");
  // 轮次不可取消/重复办结来清记录。
  assert.throws(() => world.call("review-round.close", actors.sup, { round: "rr-full" }, "close-rr-again"),
    { code: "ROUND_CLOSED" });

  world.setClock(T1 + 4_000_000);
  const northClosure = world.call<{ id: string; rounds: { round: string; manifest: string; items: number }[] }>(
    "district.close", actors.sup, { id: "close-n", district: NORTH }, "close-n").value;
  assert.equal(northClosure.id, "close-n");
  assert.equal(northClosure.rounds[0]!.items, 10);

  // 封存后不能再改复核数据或开新轮。
  assert.throws(() => world.call("review-round.uphold", actors.auditor, {
    id: "up-after-seal", round: "rr-full", item: "item-0001", note: "封存后",
  }, "up-after"), { code: "DISTRICT_CLOSED" });
  assert.throws(() => world.call("review-round.open", actors.sup, {
    id: "rr-after-seal", district: NORTH, seed: "x", quota: 1, includeEvidence: false,
  }, "open-after"), { code: "DISTRICT_CLOSED" });

  // 发布汇总采用补查后的面积。
  const release = world.call<{ totals: { count: number; sums: { areaSqm: number } } }>(
    "release.publish", actors.publisher, { id: "rel-full", label: "复核发布" }, "rel").value;
  assert.equal(release.totals.count, 12);
  const state = world.db.read().state;
  const northSeal = state.publications.closures["close-n"]!;
  const overridden = northSeal.coverage.find(row => row.target === overlap.target)!;
  assert.equal(overridden.answers.areaSqm, 999);
  assert.equal(overridden.audit?.disposition, "override");
  const originalArea = 100 + (world.northIds.indexOf(overlap.target) + 1);
  // 北区 101..110 合计 1055；重叠案原值替换为 999；南区 1001+1002。
  assert.equal(release.totals.sums.areaSqm, 1055 - originalArea + 999 + 2003);

  // 台账核验与事后复算全部通过。
  assert.deepEqual(verifyBook(state), []);
  const detail = roundDetail(world.db, actors.auditor, CAMPAIGN, "rr-full");
  assert.deepEqual(detail.checks.ok, true);
  assert.equal(detail.round.items.length, 10);
  const list = roundList(world.db, actors.sup, CAMPAIGN, NORTH);
  assert.equal(list.rounds[0]?.id, "rr-full");
  assert.equal(list.rounds[0]?.status, "closed");
  assert.equal(list.rounds[0]?.categories.overlap, 4);

  // 操作事件流保留全部轮次动作，可按区回查“为什么抽到”。
  const events = world.db.history(CAMPAIGN, NORTH, 0, 300);
  const commands = new Set(events.map(e => e.command));
  for (const name of ["review-round.open", "review-round.supplement", "review-supplement.ingest",
    "review-round.confirm", "review-round.uphold", "review-round.close", "district.close"]) {
    assert.ok(commands.has(name), "事件流缺少 " + name);
  }
});

test("HTTP 暴露预览、轮次列表/详情与登记员补查任务并执行区域鉴权", async t => {
  const world = makeWorld({ northCount: 12, clusterSize: 5 });
  t.after(() => world.close());
  const server = serve(world.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = (actor: Actor) => ({
    "x-census-user": actor.id, "x-census-role": actor.role,
    "x-census-districts": actor.districts.join(","), "content-type": "application/json",
  });

  const previewRes = await fetch(root + "/review-round-preview", {
    method: "POST", headers: headers(actors.sup),
    body: JSON.stringify({ campaign: CAMPAIGN, district: NORTH, seed: "http-seed-1", quota: 5, includeEvidence: true, linkMin: 3 }),
  });
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json() as { planHash: string; samples: unknown[]; clusters: unknown[] };
  assert.ok(previewBody.planHash);
  assert.equal(previewBody.clusters.length, 1);

  // 南区协调员预览北区被拒。
  const denied = await fetch(root + "/review-round-preview", {
    method: "POST", headers: headers({ ...actors.sup, districts: [SOUTH] }),
    body: JSON.stringify({ campaign: CAMPAIGN, district: NORTH, seed: "x", quota: 1 }),
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { code: string }).code, "DISTRICT");

  // 通过 HTTP 开轮。
  const openRes = await fetch(root + "/commands", {
    method: "POST", headers: headers(actors.sup),
    body: JSON.stringify({ key: "http-open", command: "review-round.open",
      data: { campaign: CAMPAIGN, id: "rr-http", district: NORTH, seed: "http-seed-1", quota: 5, includeEvidence: true, linkMin: 3, planHash: previewBody.planHash } }),
  });
  assert.equal(openRes.status, 201);

  const listRes = await fetch(root + `/campaigns/${CAMPAIGN}/review-rounds/${NORTH}`, { headers: headers(actors.checker) });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json() as { rounds: { id: string; categories: Record<string, number> }[] };
  assert.equal(listBody.rounds[0]?.id, "rr-http");

  const detailRes = await fetch(root + `/campaigns/${CAMPAIGN}/review-round/rr-http`, { headers: headers(actors.auditor) });
  assert.equal(detailRes.status, 200);
  const detailBody = await detailRes.json() as { checks: { ok: boolean } };
  assert.equal(detailBody.checks.ok, true);

  // 详情含完整随机依据，可供事后公开复算。
  const rawDetail = roundDetail(world.db, actors.auditor, CAMPAIGN, "rr-http");
  assert.equal(rawDetail.round.manifest.basis.algorithm, "field-census-sha256-draw-v1");
  assert.equal(rawDetail.round.manifest.basis.draw.length, rawDetail.round.manifest.basis.frameSize);

  // 给一个重叠样本开补查后，登记员任务接口可见。
  const overlap = rawDetail.round.items.find(i => i.category === "overlap") ?? rawDetail.round.items[0]!;
  const supRes = await fetch(root + "/commands", {
    method: "POST", headers: headers(actors.auditor),
    body: JSON.stringify({ key: "http-so", command: "review-round.supplement",
      data: { campaign: CAMPAIGN, id: "http-so-1", round: "rr-http", item: overlap.id, reason: "HTTP 链路补查" } }),
  });
  assert.equal(supRes.status, 201);
  const tasksRes = await fetch(root + `/campaigns/${CAMPAIGN}/review-tasks`, { headers: headers(actors.runnerA) });
  assert.equal(tasksRes.status, 200);
  const tasksBody = await tasksRes.json() as { tasks: { order: { id: string } }[] };
  assert.ok(tasksBody.tasks.some(task => task.order.id === "http-so-1"));
  // 非登记员角色不能查登记员任务。
  const forbidden = await fetch(root + `/campaigns/${CAMPAIGN}/review-tasks`, { headers: headers(actors.checker) });
  assert.equal(forbidden.status, 403);
});

test("独立复核验收脚本（CLI 同一入口）返回可回查结果", async () => {
  const summary = await reviewAcceptance();
  assert.equal(summary.台账核验问题, 0);
  assert.equal(summary.事后复算全部通过, true);
  assert.equal(summary.南北区均封存, true);
  assert.ok(summary.样本总数 >= 10);
});

test("核验能发现轮次清单、抽签顺序与样本分类被改动", t => {
  const world = makeWorld({ northCount: 10, clusterSize: 4 });
  t.after(() => world.close());
  world.call("review-round.open", actors.sup, {
    id: "rr-tamper", district: NORTH, seed: "tamper-seed", quota: 6, includeEvidence: true, linkMin: 3,
  }, "open-tamper");
  const snapshot = world.db.read().state;
  assert.deepEqual(verifyBook(snapshot), []);

  const tampered = structuredClone(snapshot);
  const round = tampered.rounds.rounds["rr-tamper"]!;
  const outsider = round.manifest.frame.map(f => f.submission)
    .find(id => !round.manifest.basis.routine.includes(id))!;
  round.manifest.basis.routine[0] = outsider;
  const firstItem = round.items[0]!;
  firstItem.category = firstItem.category === "routine" ? "evidence" : "routine";

  const codes = verifyBook(tampered).map(finding => finding.code);
  assert.ok(codes.includes("ROUND_MANIFEST_HASH"), codes.join(","));
  assert.ok(codes.includes("ROUND_DRAW") || codes.includes("ROUND_DRAW_ORDER"), codes.join(","));
  assert.ok(codes.includes("ROUND_SAMPLE_LINK"), codes.join(","));
  // 原台账未被篡改。
  assert.deepEqual(verifyBook(world.db.read().state), []);
});

test("supervisor（督导）角色与 audit-* 兼容命令名可独立办完一轮", t => {
  const world = makeWorld({ northCount: 2, clusterSize: 2 });
  t.after(() => world.close());
  const supervisor: Actor = { id: "super-1", role: "supervisor", districts: [NORTH] };
  const params = {
    campaign: CAMPAIGN, district: NORTH, seed: "sup-seed",
    quota: 2, includeEvidence: true, linkMin: 2,
  };
  const preview = previewRound(world.db, supervisor, params);
  assert.equal(preview.clusters[0]?.size, 2);
  assert.equal(preview.categories.overlap, 2);

  // audit-* 别名与规范命令共用同一处理器和计划绑定。
  const opened = world.call<{ id: string }>("audit-round.open", supervisor,
    { id: "rr-sup", ...params, planHash: preview.planHash }, "sup-open");
  assert.equal(opened.value.id, "rr-sup");

  // 督导不能代替独立复核员下结论。
  const itemId = world.db.read().state.rounds.rounds["rr-sup"]!.items[0]!.id;
  assert.throws(() => world.call("audit-round.uphold", supervisor, {
    id: "sup-bad-up", round: "rr-sup", item: itemId, note: "督导自办结论",
  }, "sup-bad-up"), { code: "ROLE" });

  for (const item of world.db.read().state.rounds.rounds["rr-sup"]!.items) {
    world.call("review-round.uphold", actors.auditor, {
      id: "sup-up-" + item.id, round: "rr-sup", item: item.id, note: "独立维持",
    }, "sup-up-" + item.id);
  }
  const closed = world.call<{ status: string }>("audit-round.close", supervisor,
    { round: "rr-sup" }, "sup-close").value;
  assert.equal(closed.status, "closed");
  assert.equal(roundList(world.db, supervisor, CAMPAIGN, NORTH).rounds[0]?.status, "closed");
  assert.deepEqual(verifyBook(world.db.read().state), []);
});
