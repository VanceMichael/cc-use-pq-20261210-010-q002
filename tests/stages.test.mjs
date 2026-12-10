import { test } from "node:test";
import assert from "node:assert/strict";
import { ArchiveReader } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { ContinuityProof, MAX_ORDINARY_PER_STAGE } from "../dist/audit/proof.js";
import { decodeFrame } from "../dist/wire/frame.js";
import { issue, decodeRecord } from "../dist/records/codec.js";
import { concatenate } from "../dist/wire/bytes.js";
import { applicableFee } from "../dist/records/model.js";
import { ReportTotals } from "../dist/report/summary.js";
import { originRows, recoveredRows } from "../dist/report/memo.js";
import { recode } from "../dist/io/recode.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shift = { kind: "shift", station: "NORTH", day: 20261210, tariff: 1300, operator: "颜师傅" };
const isCode = (code) => (error) => error?.code === code;

function amount(areaMilli) {
  return applicableFee(shift, { plot: "P", operation: "sow", areaMilli, minutes: 10, feeCents: 0 });
}
function job(ticket, plot = "P-33", areaMilli = 1000, minutes = 10) {
  return { kind: "job", ticket, plot, operation: "sow", areaMilli, minutes, feeCents: amount(areaMilli) };
}
function correction(ticket, previousSequence, plot = "P-33", areaMilli = 1600, minutes = 12) {
  return { kind: "correction", ticket, plot, operation: "sow", areaMilli, minutes,
    feeCents: amount(areaMilli), previousSequence, reason: "按实际界址复核" };
}
function voidOrder(ticket, previousSequence) {
  return { kind: "void", ticket, previousSequence, reason: "凭证回单撤销" };
}

function audit(parts, { width = 7, recover = false } = {}) {
  const input = concatenate(parts);
  const reader = new ArchiveReader({ recover });
  const events = [];
  for (let offset = 0; offset < input.length; offset += width) {
    events.push(...reader.push(input.subarray(offset, offset + width)));
  }
  events.push(...reader.finish());
  return events;
}

/** 收据正文和证据可独立复查：对帧序列重算连续摘要并核对覆盖张数。 */
function verifyReceipt(frames, receipt) {
  const proof = new ContinuityProof();
  for (const frame of frames.slice(0, receipt.count)) {
    proof.append(decodeFrame(frame));
  }
  return proof.matches(receipt.count, receipt.proof);
}

function stageParts() {
  const issuer = new ShiftIssuer(1, shift);
  const parts = [
    issuer.start(2),                       // 1 起始
    issuer.write(job("T-1"), 2),           // 2 作业
    issuer.write(job("T-2", "P-34"), 2),   // 3 作业
    issuer.receipt(2),                     // 4 第一张阶段收据，覆盖 1..3
    issuer.write(correction("T-1", 2), 2), // 5 更正，发生在第一张收据之后
    issuer.write(voidOrder("T-2", 3), 2),  // 6 撤销，发生在第一张收据之后
    issuer.write(job("T-3", "P-35"), 2),   // 7 作业
    issuer.receipt(2),                     // 8 第二张阶段收据，覆盖 1..7
    issuer.seal(2),                        // 9 最终封册
  ];
  return { parts };
}

test("阶段收据离线核验，正常结束仍以最终封册入账", () => {
  const { parts } = stageParts();
  const events = audit(parts);
  assert.equal(events.length, 1);
  const closed = events[0];
  assert.equal(closed.kind, "closed");
  assert.equal(closed.stages.length, 2);
  assert.equal(closed.entries, 8);
  assert.equal(closed.bill.totalCents, amount(1600) + amount(1000));
  assert.equal(closed.bill.activeTickets, 2);
  assert.equal(closed.bill.voidedTickets, 1);

  const frames = parts.map(frame => decodeFrame(frame));
  const stages = parts.map((part, index) => [index, decodeFrame(part), decodeRecord(decodeFrame(part))])
    .filter(([, , record]) => record.kind === "stage");
  assert.deepEqual(stages.map(([, , record]) => [record.ordinal, record.count]), [[1, 3], [2, 7]]);
  for (const [index, , record] of stages) {
    assert.equal(verifyReceipt(parts, record), true);
    assert.equal(closed.stages[record.ordinal - 1].proof, Buffer.from(record.proof).toString("hex"));
    const start = parts.slice(0, index).reduce((n, part) => n + part.length, 0);
    assert.deepEqual(closed.stages[record.ordinal - 1].span,
      { start, end: start + parts[index].length });
  }
  // 阶段收据本身不产生入账，也不冒充最终封册。
  assert.notEqual(Buffer.from(stages[1][2].proof).toString("hex"), closed.proof);
  assert.equal(closed.stages[0].view.totalCents, amount(1000) * 2);
  assert.equal(closed.stages[1].view.totalCents, amount(1600) + amount(1000));
});

test("断尾回收分别列出阶段覆盖、阶段后暂收和零入账结果", () => {
  const { parts } = stageParts();
  // 恰好结束于第一张完整阶段收据。
  const exact = audit(parts.slice(0, 4), { recover: true });
  assert.deepEqual(exact.filter(event => event.kind === "notice").map(event => event.code), ["UNSEALED"]);
  const recovered = exact.find(event => event.kind === "recovered");
  assert.equal(recovered.stages.length, 1);
  assert.equal(recovered.entries, 3);
  assert.deepEqual(recovered.verified.tickets.map(ticket => [ticket.ticket, ticket.feeCents]),
    [["T-1", amount(1000)], ["T-2", amount(1000)]]);
  assert.deepEqual(recovered.pending.tickets, []);
  assert.deepEqual(recovered.settlement, { accepted: false, cents: 0, tickets: 0 });

  // 第一张收据之后的暂收作业与更正、撤销都有记录，但没有第二张收据来确认。
  const provisional = audit(parts.slice(0, 7), { recover: true });
  const partial = provisional.find(event => event.kind === "recovered");
  assert.equal(partial.stages.length, 1);
  assert.equal(partial.verified.totalCents, amount(1000) * 2);
  assert.deepEqual(partial.pending.tickets.map(ticket => [ticket.ticket, ticket.voided === null, ticket.feeCents]),
    [["T-1", true, amount(1600)], ["T-2", false, amount(1000)], ["T-3", true, amount(1000)]]);
  assert.equal(partial.pending.voidedTickets, 1);
  assert.equal(partial.optionalPending, 0);
  assert.deepEqual(partial.settlement, { accepted: false, cents: 0, tickets: 0 });

  // 文件恰好结束于第二张完整收据：新状态进入已确认视图，先前收据的快照不变。
  const settled = audit(parts.slice(0, 8), { recover: true });
  const stable = settled.find(event => event.kind === "recovered");
  assert.equal(stable.stages.length, 2);
  assert.equal(stable.stages[0].view.totalCents, amount(1000) * 2);
  assert.equal(stable.verified.totalCents, amount(1600) + amount(1000));
  assert.deepEqual(stable.pending.tickets, []);
});

test("未写完的最后一张收据不会被当作证据", () => {
  const { parts } = stageParts();
  // 截断在第二张收据的正文中间：帧头可读，正文不完整。
  const truncated = [...parts.slice(0, 7), parts[7].subarray(0, parts[7].length - 9)];
  const events = audit(truncated, { recover: true });
  assert.deepEqual(events.filter(event => event.kind === "notice").map(event => event.code),
    ["BODY_SHORT", "UNSEALED"]);
  const recovered = events.find(event => event.kind === "recovered");
  assert.equal(recovered.stages.length, 1);
  assert.equal(recovered.verified.totalCents, amount(1000) * 2);
  assert.equal(recovered.pending.tickets.length, 3);
  assert.deepEqual(recovered.settlement, { accepted: false, cents: 0, tickets: 0 });
});

test("阶段前后存在的更正与撤销在旧收据快照和后续视图中各归其位", () => {
  const { parts } = stageParts();

  // 中途回收：第一张收据视图保留更正和撤销发生前的有效状态。
  const halfway = audit(parts.slice(0, 7), { recover: true });
  const recovered = halfway.find(event => event.kind === "recovered");
  assert.deepEqual(recovered.verified.tickets.map(ticket => [ticket.ticket, ticket.plot, ticket.feeCents, ticket.voided]),
    [["T-1", "P-33", amount(1000), null], ["T-2", "P-34", amount(1000), null]]);
  assert.deepEqual(recovered.verified.tickets.map(ticket => ticket.effective.sequence), [2, 3]);
  // 暂收视图带出新状态，但没有入账。
  assert.equal(recovered.pending.tickets.find(ticket => ticket.ticket === "T-1").feeCents, amount(1600));
  assert.equal(recovered.pending.tickets.find(ticket => ticket.ticket === "T-2").voided.sequence, 6);
  assert.equal(recovered.settlement.cents, 0);

  // 第二张收据到达后，新状态进入已确认视图；完成封册后才正式入账。
  const closed = audit(parts)[0];
  assert.equal(closed.stages[0].view.tickets.find(ticket => ticket.ticket === "T-1").feeCents, amount(1000));
  assert.equal(closed.stages[1].view.tickets.find(ticket => ticket.ticket === "T-1").feeCents, amount(1600));
  assert.equal(closed.stages[1].view.tickets.find(ticket => ticket.ticket === "T-2").voided.sequence, 6);
  assert.equal(closed.bill.totalCents, amount(1600) + amount(1000));
});

test("每张阶段收据最多覆盖 20 张普通凭证，读者拒绝超限收据", () => {
  // 签发端：20 张普通凭证可以收据，第 21 张须先收据；收据后额度重置。
  const issuer = new ShiftIssuer(3, shift);
  const parts = [issuer.start(2)];
  for (let index = 0; index < MAX_ORDINARY_PER_STAGE; index++) {
    parts.push(issuer.write(job("T-" + index), 2));
  }
  assert.throws(() => issuer.write(job("T-20"), 2), isCode("STAGE_REQUIRED"));
  const firstReceipt = issuer.receipt(2);
  assert.throws(() => issuer.receipt(2), isCode("STAGE_EMPTY"));
  parts.push(firstReceipt);
  for (let index = 0; index < MAX_ORDINARY_PER_STAGE; index++) {
    parts.push(issuer.write(job("U-" + index), 2));
  }
  parts.push(issuer.receipt(2), issuer.seal(2));
  const events = audit(parts, { width: 8192 });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "closed");
  assert.equal(events[0].stages.length, 2);
  assert.equal(events[0].stages[0].count, 1 + MAX_ORDINARY_PER_STAGE);
  assert.equal(events[0].stages[1].count, 2 + MAX_ORDINARY_PER_STAGE * 2);
  assert.equal(events[0].bill.activeTickets, MAX_ORDINARY_PER_STAGE * 2);

  // 读端：外部构造一张覆盖 21 张普通凭证的收据，摘要正确也不被当作证据。
  const ordinary = MAX_ORDINARY_PER_STAGE + 1;
  const custom = [issue(shift, 9, 1, 2)];
  const proof = new ContinuityProof();
  proof.append(decodeFrame(custom[0]));
  for (let index = 1; index <= ordinary; index++) {
    const frame = issue(job("V-" + index), 9, index + 1, 2);
    custom.push(frame);
    proof.append(decodeFrame(frame));
  }
  custom.push(issue({ kind: "stage", count: ordinary + 1, ordinal: 1, proof: proof.snapshot() }, 9, ordinary + 2, 2));
  const over = audit(custom, { recover: true });
  assert.deepEqual(over.filter(event => event.kind === "notice").map(event => event.code),
    ["STAGE_LIMIT", "UNSEALED"]);
  const recovered = over.find(event => event.kind === "recovered");
  assert.deepEqual(recovered.stages, []);
  assert.equal(recovered.pending.tickets.length, ordinary);
  assert.deepEqual(recovered.verified.tickets, []);
});

test("错误摘要或序号的阶段收据不被采纳，整册只能报告断尾", () => {
  const issuer = new ShiftIssuer(4, shift);
  const head = issuer.start(2);
  const first = issuer.write(job("T-1"), 2);
  const wrongProof = issue({ kind: "stage", count: 2, ordinal: 1, proof: new Uint8Array(32) }, 4, 3, 2);
  const wrongOrdinal = issue({ kind: "stage", count: 2, ordinal: 2, proof: new Uint8Array(32) }, 4, 3, 2);
  for (const receipt of [wrongProof, wrongOrdinal]) {
    const events = audit([head, first, receipt], { recover: true });
    assert.deepEqual(events.filter(event => event.kind === "notice").map(event => event.code),
      ["STAGE_MISMATCH", "UNSEALED"]);
    assert.equal(events.some(event => event.kind === "recovered"), false);
  }
  // 摘要不匹配的收据不会被离线复查通过。
  assert.equal(verifyReceipt([head, first], { count: 2, proof: new Uint8Array(32) }), false);
});

test("回收结果只能出现在查验中，正式费用为零", () => {
  const { parts } = stageParts();
  const events = audit(parts.slice(0, 8), { recover: true });
  const recovered = events.find(event => event.kind === "recovered");
  const totals = new ReportTotals();
  for (const event of events) {
    totals.accept(event);
  }
  assert.equal(totals.accept(recovered), false);
  const report = totals.snapshot();
  assert.equal(report.closedShifts, 0);
  assert.equal(report.stations.length, 0);
  assert.deepEqual(recovered.settlement, { accepted: false, cents: 0, tickets: 0 });
  // 查验行无论来自阶段覆盖还是暂收，都标为不可入账。
  const rows = recoveredRows({ station: "NORTH", plot: "P-33" }, recovered);
  assert.deepEqual(rows.map(row => [row.ticket, row.state, row.billable, row.cents]),
    [["T-1", "verified", false, amount(1600)]]);
  const provisional = audit(parts.slice(0, 7), { recover: true }).find(event => event.kind === "recovered");
  const pendingRows = recoveredRows({ station: "NORTH", plot: "P-33" }, provisional);
  assert.deepEqual(pendingRows.map(row => [row.ticket, row.state, row.billable]),
    [["T-1", "verified", false], ["T-1", "pending", false]]);
});

test("同一套完整来件的正常核对与中途回收后再核对的费用和原位置一致", () => {
  const { parts } = stageParts();
  const closed = audit(parts)[0];
  assert.equal(closed.bill.totalCents, amount(1600) + amount(1000));
  const finalRows = originRows({ station: "NORTH", plot: "P-33" }, closed);
  assert.equal(finalRows.length, 1);
  assert.equal(finalRows[0].cents, amount(1600));

  // 中途回收（止于第二张收据）后再次核对完整册，最终费用与原位置不变。
  const midway = audit(parts.slice(0, 8), { recover: true }).find(event => event.kind === "recovered");
  const again = audit(parts)[0];
  assert.equal(again.bill.totalCents, closed.bill.totalCents);
  assert.deepEqual(again.bill.tickets, closed.bill.tickets);
  const verifiedRows = recoveredRows({ station: "NORTH", plot: "P-33" }, midway);
  assert.equal(verifiedRows.length, 1);
  assert.deepEqual(verifiedRows[0].opening, finalRows[0].opening);
  assert.deepEqual(verifiedRows[0].effect, finalRows[0].effect);
  assert.deepEqual(verifiedRows[0].seal, midway.stages[1].span);
  assert.deepEqual(verifiedRows[0].source, finalRows[0].source);
  assert.equal(verifiedRows[0].cents, finalRows[0].cents);
  assert.equal(verifiedRows[0].state, "verified");
});

test("带阶段收据的来件仍可无损转写并保持同一账单", async () => {
  const folder = await mkdtemp(join(tmpdir(), "qzj-stage-"));
  try {
    const { parts } = stageParts();
    const source = join(folder, "source");
    const output = join(folder, "output");
    await writeFile(source, concatenate(parts));
    const stats = await recode(source, output, 2);
    assert.equal(stats.sourceBooks, 1);
    const converted = audit([await readFile(output)]);
    assert.equal(converted[0].kind, "closed");
    assert.equal(converted[0].stages.length, 2);
    assert.equal(converted[0].bill.totalCents, amount(1600) + amount(1000));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
