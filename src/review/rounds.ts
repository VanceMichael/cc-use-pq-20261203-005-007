import { code, digest, inDistrict, list, need, number, object, permission, present, sha, string, time, unique } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import { getCampaign } from "../frame/directory.js";
import type { Campaign } from "../frame/directory.js";
import { effectiveForm, validateAnswers } from "../forms/schema.js";
import type { Answers, Forms } from "../forms/schema.js";
import { decisionFor } from "./decisions.js";
import type { Review } from "./decisions.js";
import { outcomes } from "../field/returns.js";
import type { Returns } from "../field/returns.js";
import type { Roster } from "../field/roster.js";
import type { BookStore } from "../store/book.js";

/**
 * 独立复核轮（pq review round）。
 *
 * 一轮复核以开轮瞬间该区“已确认的原回执”（status=accepted 且有匹配 accept
 * 决定）为冻结抽样范围。常规抽样使用可公开复算的 SHA-256 哈希抽签；证据集中
 * 复用的回执簇由督导选择是否并入。样本一旦开轮即冻结：之后新通过的审核、
 * 重试或名录/凭单重读都不会改变本轮范围或抽签结果。
 */
export const DRAW_ALGORITHM = "field-census-sha256-draw-v1";
export const LINK_RULE = "shared-evidence-min-v1";
export const DRAW_RULE_TEXT =
  "对范围内每份原回执计算 sha256(算法|种子|回执号|回执摘要)，按哈希升序取前配额份为常规样本；" +
  "种子与全部排序键随轮次封存，任何人可用同一规则复算。";

export type SelectionReason = "routine" | "evidence";
export type ItemCategory = "routine" | "evidence" | "overlap";
export type ItemStatus =
  | "open"
  | "upheld"
  | "supplement-open"
  | "supplement-submitted"
  | "overridden";

export interface PlanParams {
  district: string;
  seed: string;
  seedLabel?: string;
  quota: number;
  includeEvidence: boolean;
  linkMin: number;
}

export interface RoundFrameEntry {
  submission: string;
  returnHash: string;
  target: string;
  district: string;
  assignment: string;
  shift: string;
  registrar: string;
  decision: string;
  originalReviewer: string;
  receivedWhen: number;
  evidence: string[];
}
export interface DrawRow {
  submission: string;
  key: string;
  position: number;
}
export interface DrawBasis {
  algorithm: string;
  seed: string;
  seedLabel?: string;
  quota: number;
  frameSize: number;
  frameHash: string;
  draw: DrawRow[];
  routine: string[];
}
export interface EvidenceCluster {
  rule: string;
  minSize: number;
  evidence: string;
  size: number;
  members: string[];
  shifts: string[];
}
export interface RoundSample {
  id: string;
  index: number;
  submission: string;
  returnHash: string;
  target: string;
  shift: string;
  assignment: string;
  registrar: string;
  originalReviewer: string;
  decision: string;
  reasons: SelectionReason[];
  category: ItemCategory;
  routineOrder?: number;
  clusterEvidence?: string;
  clusterSize?: number;
}
export interface RoundLogEntry {
  command: string;
  actor: string;
  when: number;
  note?: string;
}
export interface RoundConclusion {
  id: string;
  kind: "uphold" | "override";
  note: string;
  evidence: string[];
  stamp: Mark;
  actor: string;
  supplement?: string;
  supplementHash?: string;
  hash: string;
}
export interface SupplementOrder {
  id: string;
  round: string;
  item: string;
  campaign: string;
  district: string;
  target: string;
  originalSubmission: string;
  registrar: string;
  assignment: string;
  shift: string;
  request: { reason: string; deadline?: number; stamp: Mark; reviewer: string };
  status: "open" | "submitted" | "confirmed";
  receipts: string[];
  receipt?: string;
}
export interface SupplementReceipt {
  id: string;
  round: string;
  item: string;
  order: string;
  campaign: string;
  district: string;
  target: string;
  originalSubmission: string;
  schema: string;
  agent: string;
  observed: number;
  received: Mark;
  outcome: (typeof outcomes)[number];
  reason?: string;
  evidence: string[];
  answers: Answers;
  hash: string;
}
export interface RoundItem extends RoundSample {
  status: ItemStatus;
  conclusion?: RoundConclusion;
  supplement?: SupplementOrder;
  log: RoundLogEntry[];
}
export interface RoundManifest {
  id: string;
  campaign: string;
  district: string;
  label?: string;
  opened: Mark;
  linkRule: { enabled: boolean; minSize: number };
  frame: RoundFrameEntry[];
  basis: DrawBasis;
  clusters: EvidenceCluster[];
  samples: RoundSample[];
  hash: string;
}
export interface ReviewRound {
  id: string;
  campaign: string;
  district: string;
  label?: string;
  manifest: RoundManifest;
  status: "active" | "closed";
  closed?: Mark & { note?: string };
  items: RoundItem[];
  log: RoundLogEntry[];
}
export interface RoundBook {
  rounds: Record<string, ReviewRound>;
  supplements: Record<string, SupplementReceipt>;
}

export interface ClosureRoundItemRef {
  item: string;
  submission: string;
  reasons: SelectionReason[];
  category: ItemCategory;
  disposition: "uphold" | "override";
  conclusion: string;
  adoptedSubmission: string;
  adoptedHash: string;
}
export interface ClosureRoundRef {
  round: string;
  manifest: string;
  roundHash: string;
  status: ReviewRound["status"];
  district: string;
  items: ClosureRoundItemRef[];
}
export interface ReviewCoverageLink {
  round: string;
  manifest: string;
  item: string;
  category: ItemCategory;
  disposition: "uphold" | "override";
  conclusionHash: string;
  adopted?: { receipt: string; receiptHash: string };
}

export interface RoundPlan {
  params: PlanParams;
  frame: RoundFrameEntry[];
  basis: DrawBasis;
  clusters: EvidenceCluster[];
  samples: RoundSample[];
  hash: string;
}

export function emptyRoundBook(): RoundBook {
  return { rounds: {}, supplements: {} };
}

export function parsePlanParams(raw: unknown): PlanParams {
  const data = object(raw, "复核轮计划");
  const district = code(data.district, "调查区");
  const seed = string(data.seed, "随机依据", 128);
  need(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(seed),
    "INPUT", "随机依据只允许字母、数字及 :._- 字符", 400);
  const seedLabel = data.seedLabel === undefined
    ? undefined : string(data.seedLabel, "随机依据说明", 200);
  const quota = number(data.quota, "常规抽样配额", 1, 500);
  const includeEvidence = data.includeEvidence === undefined
    ? false : booleanFlag(data.includeEvidence, "是否纳入证据关联案");
  const linkMin = data.linkMin === undefined ? 3 : number(data.linkMin, "证据复用阈值", 2, 50);
  return { district, seed, seedLabel, quota, includeEvidence, linkMin };
}

function booleanFlag(value: unknown, label: string): boolean {
  need(typeof value === "boolean", "INPUT", label + "应为真假值", 400);
  return value;
}

/** 开轮范围：该区当时全部已确认原回执，按回执号稳定排序。 */
export function frameForDistrict(
  records: Returns, review: Review, roster: Roster, campaign: Campaign, district: string,
): RoundFrameEntry[] {
  const entries = Object.values(records.entries)
    .filter(entry => entry.campaign === campaign.id && entry.district === district && entry.status === "accepted")
    .sort((a, b) => a.id.localeCompare(b.id));
  const frame: RoundFrameEntry[] = [];
  for (const entry of entries) {
    const decision = decisionFor(review, entry);
    need(decision && decision.result === "accept" && decision.submissionHash === entry.hash,
      "ROUND_FRAME", "已接受回执缺少匹配的接受决定：" + entry.id, 500);
    const assignment = roster.assignments[entry.assignment];
    need(assignment, "ROUND_FRAME", "回执对应派工缺失：" + entry.id, 500);
    frame.push({
      submission: entry.id,
      returnHash: entry.hash,
      target: entry.target,
      district,
      assignment: entry.assignment,
      shift: assignment.shift,
      registrar: entry.agent,
      decision: decision.id,
      originalReviewer: decision.stamp.who,
      receivedWhen: entry.received.when,
      evidence: [...entry.evidence],
    });
  }
  return frame;
}

/** 证据集中复用簇：同一证据摘要被不少于 minSize 份不同回执使用。 */
export function evidenceClusters(frame: RoundFrameEntry[], minSize: number): EvidenceCluster[] {
  const byEvidence = new Map<string, RoundFrameEntry[]>();
  for (const entry of frame) {
    for (const evidence of entry.evidence) {
      const bucket = byEvidence.get(evidence) ?? [];
      bucket.push(entry);
      byEvidence.set(evidence, bucket);
    }
  }
  const clusters: EvidenceCluster[] = [];
  for (const [evidence, members] of byEvidence) {
    const distinct = new Map<string, RoundFrameEntry>();
    for (const member of members) {
      distinct.set(member.submission, member);
    }
    if (distinct.size < minSize) {
      continue;
    }
    const rows = [...distinct.values()];
    clusters.push({
      rule: LINK_RULE,
      minSize,
      evidence,
      size: rows.length,
      members: rows.map(row => row.submission).sort((a, b) => a.localeCompare(b)),
      shifts: [...new Set(rows.map(row => row.shift))].sort((a, b) => a.localeCompare(b)),
    });
  }
  return clusters.sort((a, b) => b.size - a.size || a.evidence.localeCompare(b.evidence));
}

/** 确定性哈希抽签：任何人拿到种子与范围都能复算。 */
export function drawBasis(
  frame: RoundFrameEntry[], seed: string, seedLabel: string | undefined, quota: number,
): DrawBasis {
  const rows = frame.map(entry => ({
    submission: entry.submission,
    key: digest({ alg: DRAW_ALGORITHM, seed, submission: entry.submission, returnHash: entry.returnHash }),
  }));
  rows.sort((a, b) => a.key === b.key
    ? a.submission.localeCompare(b.submission)
    : a.key < b.key ? -1 : 1);
  const draw: DrawRow[] = rows.map((row, index) => ({
    submission: row.submission, key: row.key, position: index + 1,
  }));
  return {
    algorithm: DRAW_ALGORITHM,
    seed,
    ...(seedLabel === undefined ? {} : { seedLabel }),
    quota,
    frameSize: frame.length,
    frameHash: digest(frame),
    draw,
    routine: draw.slice(0, quota).map(row => row.submission),
  };
}

function primaryClusterFor(clusters: EvidenceCluster[], submission: string): EvidenceCluster | undefined {
  let chosen: EvidenceCluster | undefined;
  for (const cluster of clusters) {
    if (!cluster.members.includes(submission)) {
      continue;
    }
    if (!chosen || cluster.size > chosen.size ||
      (cluster.size === chosen.size && cluster.evidence < chosen.evidence)) {
      chosen = cluster;
    }
  }
  return chosen;
}

/** 依据当前台账计算一轮计划（预览与开轮共用，保证核对结果即封存结果）。 */
export function buildRoundPlan(
  records: Returns, review: Review, roster: Roster,
  campaign: Campaign, params: PlanParams,
): RoundPlan {
  present(campaign.districts[params.district], "调查区");
  const frame = frameForDistrict(records, review, roster, campaign, params.district);
  need(frame.length > 0, "ROUND_SCOPE_EMPTY", "该区没有已确认的原回执，不能建立复核轮");
  need(params.quota <= frame.length, "QUOTA_RANGE", "常规抽样配额超过已确认回执数");
  const basis = drawBasis(frame, params.seed, params.seedLabel, params.quota);
  const clusters = evidenceClusters(frame, params.linkMin);
  const bySubmission = new Map(frame.map(entry => [entry.submission, entry]));
  const routineOrder = new Map(basis.routine.map((submission, index) => [submission, index + 1]));
  const selected = new Set<string>(basis.routine);
  if (params.includeEvidence) {
    for (const cluster of clusters) {
      for (const member of cluster.members) {
        selected.add(member);
      }
    }
  }
  const samples: RoundSample[] = [...selected].sort((a, b) => a.localeCompare(b))
    .map((submission, index) => {
      const frameEntry = present(bySubmission.get(submission), "范围回执");
      const isRoutine = routineOrder.has(submission);
      const cluster = params.includeEvidence ? primaryClusterFor(clusters, submission) : undefined;
      const isEvidence = Boolean(cluster);
      const reasons: SelectionReason[] = [
        ...(isRoutine ? ["routine" as const] : []),
        ...(isEvidence ? ["evidence" as const] : []),
      ];
      const category: ItemCategory = isRoutine && isEvidence
        ? "overlap" : isRoutine ? "routine" : "evidence";
      return {
        id: "item-" + String(index + 1).padStart(4, "0"),
        index: index + 1,
        submission,
        returnHash: frameEntry.returnHash,
        target: frameEntry.target,
        shift: frameEntry.shift,
        assignment: frameEntry.assignment,
        registrar: frameEntry.registrar,
        originalReviewer: frameEntry.originalReviewer,
        decision: frameEntry.decision,
        reasons,
        category,
        ...(routineOrder.get(submission) === undefined ? {} : { routineOrder: routineOrder.get(submission) }),
        ...(cluster ? { clusterEvidence: cluster.evidence, clusterSize: cluster.size } : {}),
      };
    });
  const hash = digest({ campaign: campaign.id, district: params.district, params, frame, basis, clusters, samples });
  return { params, frame, basis, clusters, samples, hash };
}

export function previewRound(store: BookStore, actor: Actor, raw: unknown) {
  permission(actor, "coordinator", "reviewer", "supervisor");
  const data = object(raw, "复核轮预览");
  const { state, sequence, now } = store.read();
  const campaign = getCampaign(state.directory, data.campaign);
  const params = parsePlanParams(data);
  inDistrict(actor, params.district);
  const plan = buildRoundPlan(state.records, state.review, state.roster, campaign, params);
  const active = Object.values(state.rounds.rounds).find(round =>
    round.campaign === campaign.id && round.district === params.district && round.status === "active");
  return {
    sequence,
    viewedAt: now,
    rule: DRAW_RULE_TEXT,
    planHash: plan.hash,
    campaign: campaign.id,
    district: params.district,
    activeRound: active?.id,
    params: plan.params,
    frameSize: plan.frame.length,
    frame: plan.frame.map(entry => ({
      submission: entry.submission, target: entry.target, shift: entry.shift,
      registrar: entry.registrar, originalReviewer: entry.originalReviewer, returnHash: entry.returnHash,
      evidence: entry.evidence,
    })),
    basis: plan.basis,
    clusters: plan.clusters,
    samples: plan.samples,
    categories: countCategories(plan.samples),
  };
}

export function countCategories(samples: RoundSample[]): Record<ItemCategory, number> {
  const counts: Record<ItemCategory, number> = { routine: 0, evidence: 0, overlap: 0 };
  for (const sample of samples) {
    counts[sample.category] += 1;
  }
  return counts;
}

export function roundSummary(round: ReviewRound) {
  const categories = countCategories(round.items);
  const statuses = {
    open: round.items.filter(i => i.status === "open").length,
    upheld: round.items.filter(i => i.status === "upheld").length,
    supplementOpen: round.items.filter(i => i.status === "supplement-open").length,
    supplementSubmitted: round.items.filter(i => i.status === "supplement-submitted").length,
    overridden: round.items.filter(i => i.status === "overridden").length,
  };
  return {
    id: round.id,
    campaign: round.campaign,
    district: round.district,
    label: round.label,
    status: round.status,
    opened: round.manifest.opened,
    closed: round.closed,
    seed: round.manifest.basis.seed,
    seedLabel: round.manifest.basis.seedLabel,
    algorithm: round.manifest.basis.algorithm,
    quota: round.manifest.basis.quota,
    frameSize: round.manifest.basis.frameSize,
    frameHash: round.manifest.basis.frameHash,
    manifest: round.manifest.hash,
    linkRule: round.manifest.linkRule,
    clusterCount: round.manifest.clusters.length,
    categories,
    statuses,
    items: round.items.map(item => ({
      id: item.id,
      index: item.index,
      submission: item.submission,
      target: item.target,
      shift: item.shift,
      registrar: item.registrar,
      originalReviewer: item.originalReviewer,
      reasons: item.reasons,
      category: item.category,
      routineOrder: item.routineOrder,
      clusterEvidence: item.clusterEvidence,
      clusterSize: item.clusterSize,
      status: item.status,
      conclusionKind: item.conclusion?.kind,
      conclusionHash: item.conclusion?.hash,
      supplement: item.supplement ? {
        id: item.supplement.id, status: item.supplement.status,
        receipt: item.supplement.receipt, registrar: item.supplement.registrar,
      } : undefined,
    })),
  };
}

export function roundAt(book: RoundBook, campaign: Campaign, id: unknown): ReviewRound {
  const round = present(book.rounds[code(id, "复核轮编号")], "复核轮");
  need(round.campaign === campaign.id, "ROUND_SCOPE", "复核轮不属于此批次");
  return round;
}

export function itemAt(round: ReviewRound, id: unknown): RoundItem {
  const itemId = code(id, "复核条目");
  return present(round.items.find(item => item.id === itemId), "复核条目");
}
function independentCloser(actor: Actor, item: RoundItem): void {
  need(actor.id !== item.registrar && actor.id !== item.originalReviewer,
    "ROUND_INDEPENDENCE", "原登记员或原审核员不得独立关闭本人参与的复核", 403);
}

function conclusionIdFree(book: RoundBook, id: string): void {
  need(!Object.values(book.rounds).some(round =>
    round.items.some(item => item.conclusion?.id === id)),
    "CONCLUSION_EXISTS", "复核结论号已使用");
}

function orderIdFree(book: RoundBook, id: string): void {
  need(!Object.values(book.rounds).some(round =>
    round.items.some(item => item.supplement?.id === id)),
    "SUPPLEMENT_EXISTS", "补查单号已使用");
}

export function findSupplementOrder(
  book: RoundBook, orderId: string,
): { order: SupplementOrder; round: ReviewRound; item: RoundItem } | undefined {
  for (const round of Object.values(book.rounds)) {
    for (const item of round.items) {
      if (item.supplement?.id === orderId) {
        return { order: item.supplement, round, item };
      }
    }
  }
  return undefined;
}

/** 开轮：核对过的计划在此冻结为正式轮次，样本与随机依据不可再变。 */
export function openRound(
  book: RoundBook, records: Returns, review: Review,
  roster: Roster, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): ReviewRound {
  permission(actor, "coordinator", "supervisor");
  const data = object(raw, "开轮请求");
  const id = code(data.id, "复核轮编号");
  need(!book.rounds[id], "ROUND_EXISTS", "复核轮编号已使用");
  const params = parsePlanParams(data);
  inDistrict(actor, params.district);
  const label = data.label === undefined ? undefined : string(data.label, "轮次说明", 120);
  const plan = buildRoundPlan(records, review, roster, campaign, params);
  if (data.planHash !== undefined) {
    need(sha(data.planHash, "计划摘要") === plan.hash,
      "PLAN_CHANGED", "预览计划与当前范围不一致，请重新核对范围与随机依据");
  }
  need(!Object.values(book.rounds).some(round =>
    round.campaign === campaign.id && round.district === params.district && round.status === "active"),
    "ROUND_ACTIVE", "该区已有进行中的复核轮，办结后才能开新轮");
  const opened: Mark = { who: actor.id, when: stamp.when };
  const manifestTerms = {
    id,
    campaign: campaign.id,
    district: params.district,
    ...(label === undefined ? {} : { label }),
    opened,
    linkRule: { enabled: params.includeEvidence, minSize: params.linkMin },
    frame: plan.frame,
    basis: plan.basis,
    clusters: plan.clusters,
    samples: plan.samples,
  };
  const manifest: RoundManifest = { ...manifestTerms, hash: digest(manifestTerms) };
  const items: RoundItem[] = manifest.samples.map(sample => ({
    ...sample,
    status: "open" as const,
    log: [{ command: "review-round.open", actor: actor.id, when: stamp.when }],
  }));
  const round: ReviewRound = {
    id,
    campaign: campaign.id,
    district: params.district,
    ...(label === undefined ? {} : { label }),
    manifest,
    status: "active",
    items,
    log: [{ command: "review-round.open", actor: actor.id, when: stamp.when }],
  };
  book.rounds[id] = round;
  return round;
}

/** 独立复核员维持旧结论。 */
export function upholdRoundItem(
  book: RoundBook, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): { round: string; item: string; status: ItemStatus; conclusion: RoundConclusion } {
  permission(actor, "reviewer");
  const data = object(raw, "复核维持结论");
  const round = roundAt(book, campaign, data.round);
  inDistrict(actor, round.district);
  const item = itemAt(round, data.item);
  const id = code(data.id, "结论号");
  conclusionIdFree(book, id);
  const note = string(data.note, "复核说明", 800);
  const evidence = data.evidence === undefined ? [] : [sha(data.evidence, "复核凭证摘要")];
  need(item.status === "open", "ITEM_STATE", "该样本已进入补查或已有结论");
  independentCloser(actor, item);
  const terms = { id, kind: "uphold" as const, note, evidence, stamp, actor: actor.id };
  const conclusion: RoundConclusion = { ...terms, hash: digest(terms) };
  item.conclusion = conclusion;
  item.status = "upheld";
  item.log.push({ command: "review-round.uphold", actor: actor.id, when: stamp.when, note: id });
  return { round: round.id, item: item.id, status: item.status, conclusion };
}

/** 独立复核员提出实地补查；同一样本只有一张补查单。 */
export function openSupplementOrder(
  book: RoundBook, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): SupplementOrder {
  permission(actor, "reviewer");
  const data = object(raw, "补查安排");
  const round = roundAt(book, campaign, data.round);
  inDistrict(actor, round.district);
  const item = itemAt(round, data.item);
  const id = code(data.id, "补查单号");
  orderIdFree(book, id);
  const reason = string(data.reason, "补查要求", 800);
  let deadline: number | undefined;
  if (data.deadline !== undefined) {
    deadline = time(data.deadline, "补查截止时间");
    need(deadline > stamp.when && deadline <= stamp.when + 30 * 86_400_000,
      "SUPPLEMENT_DEADLINE", "补查截止应在当前时间之后 30 天以内", 400);
  }
  need(item.status === "open", "ITEM_STATE", "该样本已安排补查或已有结论，不能重复开单");
  independentCloser(actor, item);
  const order: SupplementOrder = {
    id,
    round: round.id,
    item: item.id,
    campaign: round.campaign,
    district: round.district,
    target: item.target,
    originalSubmission: item.submission,
    registrar: item.registrar,
    assignment: item.assignment,
    shift: item.shift,
    request: { reason, ...(deadline === undefined ? {} : { deadline }), stamp, reviewer: actor.id },
    status: "open",
    receipts: [],
  };
  item.supplement = order;
  item.status = "supplement-open";
  item.log.push({ command: "review-round.supplement", actor: actor.id, when: stamp.when, note: id });
  return order;
}

/** 原登记员沿原案提交补查回执；复用正常表校验与凭证规则。 */
export function ingestSupplement(
  book: RoundBook, records: Returns, forms: Forms, campaign: Campaign,
  raw: unknown, actor: Actor, stamp: Mark,
): SupplementReceipt {
  permission(actor, "enumerator");
  const data = object(raw, "补查回执");
  const id = code(data.id, "补查回执号");
  need(!book.supplements[id], "SUPPLEMENT_RECEIPT_EXISTS", "补查回执号已使用");
  const orderId = code(data.order, "补查单号");
  const found = present(findSupplementOrder(book, orderId), "补查单");
  const { order, item } = found;
  need(order.campaign === campaign.id, "SUPPLEMENT_SCOPE", "补查单不属于此批次");
  inDistrict(actor, order.district);
  need(actor.id === order.registrar, "SUPPLEMENT_OWNER", "补查回执只能由该案原登记员提交", 403);
  need(order.status === "open", "SUPPLEMENT_STATE", "该补查单已有回执或已经确认");
  const original = present(records.entries[order.originalSubmission], "原回执");
  const observed = time(data.observed, "补查采集时间");
  need(observed <= stamp.when, "FUTURE_OBSERVATION", "补查采集时刻晚于收件时刻");
  need(observed >= original.observed, "SUPPLEMENT_TIME", "补查采集不能早于原回执采集");
  const form = effectiveForm(forms, campaign, observed);
  const target = present(campaign.targets[order.target], "调查对象");
  const outcome = enumerationOutcome(data.outcome);
  const evidence = list(data.evidence, "现场凭证", x => sha(x, "凭证摘要"), 1, 12);
  unique(evidence, "现场凭证");
  const reason = outcome === "collected" ? undefined : string(data.reason, "未填报原因");
  const answers = outcome === "collected"
    ? validateAnswers(form, target.kind, data.answers)
    : {};
  if (outcome !== "collected") {
    need(data.answers === undefined || Object.keys(object(data.answers, "指标数据")).length === 0,
      "OUTCOME_ANSWERS", "未填报结果不能保留数量", 400);
  }
  const terms = {
    id, round: order.round, item: order.item, order: order.id,
    campaign: campaign.id, district: order.district, target: order.target,
    originalSubmission: order.originalSubmission, schema: form.id, agent: actor.id,
    observed, received: stamp, outcome,
    ...(reason === undefined ? {} : { reason }), evidence, answers,
  };
  const receipt: SupplementReceipt = { ...terms, hash: digest(terms) };
  book.supplements[id] = receipt;
  order.receipts.push(id);
  order.receipt = id;
  order.status = "submitted";
  item.status = "supplement-submitted";
  item.log.push({ command: "review-supplement.ingest", actor: actor.id, when: stamp.when, note: id });
  return receipt;
}

function enumerationOutcome(value: unknown): SupplementReceipt["outcome"] {
  need(typeof value === "string" && (outcomes as readonly string[]).includes(value),
    "INPUT", "访问结果取值无效", 400);
  return value as SupplementReceipt["outcome"];
}

/** 独立复核员确认补查：该结论成为本案唯一覆盖结论。 */
export function confirmSupplement(
  book: RoundBook, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): { round: string; item: string; status: ItemStatus; conclusion: RoundConclusion; receipt: { id: string; hash: string } } {
  permission(actor, "reviewer");
  const data = object(raw, "补查确认");
  const round = roundAt(book, campaign, data.round);
  inDistrict(actor, round.district);
  const item = itemAt(round, data.item);
  const id = code(data.id, "确认结论号");
  conclusionIdFree(book, id);
  const note = string(data.note, "确认说明", 800);
  const evidence = data.evidence === undefined ? [] : [sha(data.evidence, "复核凭证摘要")];
  const order = present(item.supplement, "补查单");
  need(item.status === "supplement-submitted" && order.status === "submitted" && order.receipt,
    "SUPPLEMENT_STATE", "补查回执尚未提交，不能确认");
  independentCloser(actor, item);
  const receipt = present(book.supplements[order.receipt], "补查回执");
  const terms = {
    id, kind: "override" as const, note, evidence, stamp, actor: actor.id,
    supplement: receipt.id, supplementHash: receipt.hash,
  };
  const conclusion: RoundConclusion = { ...terms, hash: digest(terms) };
  item.conclusion = conclusion;
  item.status = "overridden";
  order.status = "confirmed";
  item.log.push({ command: "review-round.confirm", actor: actor.id, when: stamp.when, note: id });
  return { round: round.id, item: item.id, status: item.status, conclusion, receipt: { id: receipt.id, hash: receipt.hash } };
}

/** 督导办结轮次：所有条目必须已有终局结论。 */
export function closeRound(
  book: RoundBook, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): { id: string; status: ReviewRound["status"]; closed: ReviewRound["closed"]; items: number } {
  permission(actor, "coordinator", "supervisor");
  const data = object(raw, "轮次办结");
  const round = roundAt(book, campaign, data.round);
  inDistrict(actor, round.district);
  need(round.status === "active", "ROUND_CLOSED", "复核轮已经办结");
  const pending = unresolvedItems(round);
  need(pending.length === 0, "ROUND_ITEMS_OPEN",
    "仍有复核条目未结论：" + pending.slice(0, 8).map(item => item.id).join("、"));
  const note = data.note === undefined ? undefined : string(data.note, "办结说明", 800);
  const closed: Mark & { note?: string } = { who: actor.id, when: stamp.when, ...(note === undefined ? {} : { note }) };
  round.status = "closed";
  round.closed = closed;
  round.log.push({ command: "review-round.close", actor: actor.id, when: stamp.when, ...(note === undefined ? {} : { note }) });
  return { id: round.id, status: round.status, closed: round.closed, items: round.items.length };
}

export function unresolvedItems(round: ReviewRound): RoundItem[] {
  return round.items.filter(item => item.status !== "upheld" && item.status !== "overridden");
}

/** 封存闸门：区内任何轮次还有未终局条目，就不能用旧结果封存。 */
export function reviewGate(
  book: RoundBook, campaignId: string, district: string,
): { totalRounds: number; pending: number; items: { round: string; item: string }[] } {
  const rounds = Object.values(book.rounds).filter(round =>
    round.campaign === campaignId && round.district === district);
  const items = rounds.flatMap(round =>
    unresolvedItems(round).map(item => ({ round: round.id, item: item.id })));
  return { totalRounds: rounds.length, pending: items.length, items };
}

/** 封存前把所有条目已终局的活动轮次一并办结（与封存同一操作留痕）。 */
export function finalizeRoundsForClosure(
  book: RoundBook, campaign: Campaign, district: string, actor: Actor, at: number,
): ReviewRound[] {
  const stamp: Mark = { who: actor.id, when: at };
  const finalized: ReviewRound[] = [];
  for (const round of Object.values(book.rounds)) {
    if (round.campaign !== campaign.id || round.district !== district || round.status !== "active") {
      continue;
    }
    if (unresolvedItems(round).length > 0) {
      continue;
    }
    round.status = "closed";
    round.closed = { who: actor.id, when: at, note: "随分区封存办结" };
    round.log.push({ command: "district.close", actor: actor.id, when: at, note: "随分区封存办结" });
    finalized.push(round);
  }
  return finalized;
}

export function closureRoundRefs(
  book: RoundBook, campaignId: string, district: string,
): ClosureRoundRef[] {
  return Object.values(book.rounds)
    .filter(round => round.campaign === campaignId && round.district === district)
    .sort((a, b) => a.manifest.opened.when - b.manifest.opened.when || a.id.localeCompare(b.id))
    .map(round => ({
      round: round.id,
      manifest: round.manifest.hash,
      roundHash: digest(round),
      status: round.status,
      district,
      items: round.items.map(item => {
        const conclusion = present(item.conclusion, "复核结论");
        const overridden = item.status === "overridden";
        const receiptId = overridden ? present(item.supplement?.receipt, "补查回执号") : undefined;
        const receipt = receiptId === undefined ? undefined : present(book.supplements[receiptId], "补查回执");
        return {
          item: item.id,
          submission: item.submission,
          reasons: [...item.reasons],
          category: item.category,
          disposition: overridden ? "override" as const : "uphold" as const,
          conclusion: conclusion.hash,
          adoptedSubmission: overridden && receipt ? receipt.id : item.submission,
          adoptedHash: overridden && receipt ? receipt.hash : item.returnHash,
        };
      }),
    }));
}

export interface CaseAdoption {
  round: ReviewRound;
  item: RoundItem;
  conclusion: RoundConclusion;
  supplement?: SupplementReceipt;
}

/** 每个对象当前生效的复核采用结论（后一轮覆盖前一轮）。 */
export function adoptionFor(
  book: RoundBook, campaignId: string, district: string,
): Map<string, CaseAdoption> {
  const map = new Map<string, CaseAdoption>();
  for (const round of Object.values(book.rounds)) {
    if (round.campaign !== campaignId || round.district !== district) {
      continue;
    }
    for (const item of round.items) {
      if (item.status !== "upheld" && item.status !== "overridden") {
        continue;
      }
      const conclusion = present(item.conclusion, "复核结论");
      const supplement = item.status === "overridden" && item.supplement?.receipt
        ? book.supplements[item.supplement.receipt] : undefined;
      map.set(item.target, { round, item, conclusion, supplement });
    }
  }
  return map;
}

export function coverageAuditLink(adoption: CaseAdoption): ReviewCoverageLink {
  return {
    round: adoption.round.id,
    manifest: adoption.round.manifest.hash,
    item: adoption.item.id,
    category: adoption.item.category,
    disposition: adoption.item.status === "overridden" ? "override" : "uphold",
    conclusionHash: adoption.conclusion.hash,
    ...(adoption.supplement
      ? { adopted: { receipt: adoption.supplement.id, receiptHash: adoption.supplement.hash } }
      : {}),
  };
}

/** 事后复算轮次：清单哈希、抽签、证据簇与结论哈希全部可独立核对。 */
export function recheckRound(round: ReviewRound, supplements: Record<string, SupplementReceipt>) {
  const manifest = round.manifest;
  const { hash: manifestHash, ...manifestTerms } = manifest;
  const manifestOk = digest(manifestTerms) === manifestHash;
  const recomputedBasis = drawBasis(
    manifest.frame, manifest.basis.seed, manifest.basis.seedLabel, manifest.basis.quota);
  const drawOk = digest(recomputedBasis) === digest(manifest.basis);
  const recomputedClusters = evidenceClusters(manifest.frame, manifest.linkRule.minSize);
  const clustersOk = digest(recomputedClusters) === digest(manifest.clusters);
  let workflowOk = true;
  for (const item of round.items) {
    const sample = manifest.samples.find(candidate => candidate.id === item.id);
    if (!sample || sample.submission !== item.submission || sample.category !== item.category ||
      sample.returnHash !== item.returnHash || digest([...sample.reasons]) !== digest([...item.reasons])) {
      workflowOk = false;
    }
    if (item.conclusion) {
      const { hash: conclusionHash, ...conclusionTerms } = item.conclusion;
      if (digest(conclusionTerms) !== conclusionHash) {
        workflowOk = false;
      }
    }
    if (item.status === "overridden") {
      const receiptId = item.supplement?.receipt;
      const receipt = receiptId ? supplements[receiptId] : undefined;
      if (!receipt || !item.conclusion?.supplement || item.conclusion.supplement !== receipt.id ||
        item.supplement?.status !== "confirmed") {
        workflowOk = false;
      } else {
        const { hash: receiptHash, ...receiptTerms } = receipt;
        if (digest(receiptTerms) !== receiptHash) {
          workflowOk = false;
        }
      }
    }
  }
  return {
    manifest: manifestOk,
    draw: drawOk,
    clusters: clustersOk,
    workflow: workflowOk,
    ok: manifestOk && drawOk && clustersOk && workflowOk,
  };
}
