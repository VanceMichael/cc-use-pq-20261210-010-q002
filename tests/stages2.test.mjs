import { test } from "node:test";
import assert from "node:assert/strict";
import { ArchiveReader } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { concatenate } from "../dist/wire/bytes.js";
import { applicableFee } from "../dist/records/model.js";
import { decodeFrame } from "../dist/wire/frame.js";
import { decodeRecord } from "../dist/records/codec.js";
import { originRows } from "../dist/report/memo.js";
import { recoveredRows } from "../dist/report/memo.js";

const shift = { kind: "shift", station: "NORTH", day: 20261210, tariff: 1300, operator: "颜师傅" };
const fee = area => applicableFee(shift, { plot: "P", operation: "sow", areaMilli: area, minutes: 5, feeCents: 0 });

function audit(parts, recover = false) {
  const reader = new ArchiveReader({ recover });
  const events = reader.push(concatenate(parts));
  return [...events, ...reader.finish()];
}

test("阶段收据可独立核验：覆盖数、序号与连续摘要", () => {
  const issuer = new ShiftIssuer(5, shift);
  const parts = [issuer.start(1)];
  parts.push(issuer.write({ kind: "job", ticket: "A", plot: "P-1", operation: "sow",
    areaMilli: 1000, minutes: 5, feeCents: fee(1000) }, 1));
  parts.push(issuer.receipt(1));
  parts.push(issuer.seal(1));
  const closed = audit(parts)[0];
  assert.equal(closed.kind, "closed");
  assert.equal(closed.stages.length, 1);
  const record = decodeRecord(decodeFrame(parts[2]));
  assert.equal(record.kind, "stage");
  assert.equal(record.count, 2);
  assert.equal(record.ordinal, 1);
  assert.equal(Buffer.from(record.proof).toString("hex"), closed.stages[0].proof);
  // 最终封册的摘要包含收据本身，所以两者不同。
  assert.notEqual(closed.proof, closed.stages[0].proof);
});

test("止于收据、半张收据和缺少收据的断尾文件分别给出可查验结果", () => {
  const issuer = new ShiftIssuer(6, shift);
  const head = issuer.start(2);
  const first = issuer.write({ kind: "job", ticket: "A", plot: "P-1", operation: "sow",
    areaMilli: 1000, minutes: 5, feeCents: fee(1000) }, 2);
  const receipt = issuer.receipt(2);
  const second = issuer.write({ kind: "job", ticket: "B", plot: "P-2", operation: "sow",
    areaMilli: 500, minutes: 5, feeCents: fee(500) }, 2);

  const exact = audit([head, first, receipt], true);
  const recoveredExact = exact.find(event => event.kind === "recovered");
  assert.equal(recoveredExact.stages[0].count, 2);
  assert.deepEqual(recoveredExact.pending.tickets, []);
  assert.deepEqual(recoveredExact.settlement, { accepted: false, cents: 0, tickets: 0 });

  // 第二张收据正文只写了一半：帧头完整、正文不完整，不能作为证据。
  const half = audit([head, first, receipt, second, receipt.slice(0, 40)], true);
  assert.deepEqual(half.filter(event => event.kind === "notice").map(event => event.code),
    ["BODY_SHORT", "UNSEALED"]);
  const partial = half.find(event => event.kind === "recovered");
  assert.equal(partial.stages.length, 1);
  assert.equal(partial.pending.tickets.length, 1);
  assert.equal(partial.settlement.cents, 0);

  const noReceipt = audit([head, first], true);
  const bare = noReceipt.find(event => event.kind === "recovered");
  assert.deepEqual(bare.stages, []);
  assert.equal(bare.verified.tickets.length, 0);
  assert.equal(bare.pending.tickets.length, 1);
  assert.equal(bare.settlement.cents, 0);
});

test("正式核对默认不暴露断尾回收，只报告 UNSEALED", () => {
  const issuer = new ShiftIssuer(7, shift);
  const head = issuer.start(2);
  const job = issuer.write({ kind: "job", ticket: "A", plot: "P-1", operation: "sow",
    areaMilli: 1000, minutes: 5, feeCents: fee(1000) }, 2);
  const receipt = issuer.receipt(2);
  const events = audit([head, job, receipt]);
  assert.deepEqual(events.map(event => event.code ?? event.kind), ["UNSEALED"]);
  assert.equal(events.some(event => event.kind === "recovered"), false);
});

test("回收查验行保留原位置，与完整册的入账位置一致", () => {
  const issuer = new ShiftIssuer(8, shift);
  const head = issuer.start(2);
  const job = issuer.write({ kind: "job", ticket: "A", plot: "P-1", operation: "sow",
    areaMilli: 1000, minutes: 5, feeCents: fee(1000) }, 2);
  const receipt = issuer.receipt(2);
  const tail = issuer.seal(2);
  const closed = audit([head, job, receipt, tail])[0];
  const recovered = audit([head, job, receipt], true).find(event => event.kind === "recovered");
  const closedRows = originRows({ station: "NORTH", plot: "P-1" }, closed);
  const recoveredRow = recoveredRows({ station: "NORTH", plot: "P-1" }, recovered)[0];
  assert.deepEqual(recoveredRow.opening, closedRows[0].opening);
  assert.deepEqual(recoveredRow.effect, closedRows[0].effect);
  assert.equal(recoveredRow.cents, closedRows[0].cents);
  assert.deepEqual(recoveredRow.source, closedRows[0].source);
  assert.equal(recoveredRow.billable, false);
  assert.equal(recoveredRow.state, "verified");
});
