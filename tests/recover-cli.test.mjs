import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveReader } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { concatenate } from "../dist/wire/bytes.js";
import { applicableFee } from "../dist/records/model.js";
import { compareArchives } from "../dist/report/reconcile.js";

const shift = { kind: "shift", station: "NORTH", day: 20261210, tariff: 1300, operator: "颜师傅" };
const fee = area => applicableFee(shift, { plot: "P", operation: "sow", areaMilli: area, minutes: 5, feeCents: 0 });
const job = (ticket, plot, area = 1000) => ({ kind: "job", ticket, plot, operation: "sow",
  areaMilli: area, minutes: 5, feeCents: fee(area) });

function cli(...args) {
  const output = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
  const rows = output.stdout.trim() ? output.stdout.trim().split("\n").map(row => JSON.parse(row)) : [];
  return { status: output.status, rows, stderr: output.stderr };
}

async function sandbox(run) {
  const folder = await mkdtemp(join(tmpdir(), "qzj-cli-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function stages() {
  const issuer = new ShiftIssuer(11, shift);
  return [
    issuer.start(2),
    issuer.write(job("T-1", "P-1"), 2),
    issuer.write(job("T-2", "P-1", 500), 2),
    issuer.receipt(2),
    issuer.write({ kind: "correction", ticket: "T-1", plot: "P-1", operation: "sow",
      areaMilli: 1200, minutes: 6, feeCents: fee(1200), previousSequence: 2, reason: "复查" }, 2),
    issuer.seal(2),
  ];
}

test("recover 命令分别输出已确认、暂收与入账结果并返回零费用", async () => {
  await sandbox(async folder => {
    const parts = stages();
    const complete = join(folder, "complete.workpack");
    await writeFile(complete, concatenate(parts));
    const cut = join(folder, "cut.workpack");
    await writeFile(cut, concatenate(parts.slice(0, 4)));

    const exact = cli("recover", cut);
    assert.equal(exact.status, 2);
    assert.deepEqual(exact.rows.map(row => row.kind === "notice" ? row.code : row.kind),
      ["UNSEALED", "recovered", "recover-totals"]);
    const recovered = exact.rows[1];
    assert.equal(recovered.stages.length, 1);
    assert.equal(recovered.verified.totalCents, fee(1000) + fee(500));
    assert.deepEqual(recovered.pending.tickets, []);
    assert.deepEqual(recovered.settlement, { accepted: false, cents: 0, tickets: 0 });
    assert.equal(exact.rows[2].recovered, 1);

    // 没有断尾册时返回 3，不把缺失当成功。
    const empty = join(folder, "empty.workpack");
    await writeFile(empty, new Uint8Array());
    const none = cli("recover", empty);
    assert.equal(none.status, 3);

    const full = cli("audit", complete);
    assert.equal(full.status, 0);
    const closed = full.rows.find(row => row.kind === "closed");
    assert.equal(closed.stages.length, 1);
    assert.equal(closed.bill.totalCents, fee(1200) + fee(500));
    assert.equal(closed.included, true);
    const totals = full.rows.find(row => row.kind === "totals");
    assert.equal(totals.closedShifts, 1);
    assert.equal(totals.warnings, 0);

    // 对读把断尾文件计为诊断，已封册之间仍按摘要和内容比对。
    const other = join(folder, "other.workpack");
    const issuer = new ShiftIssuer(12, shift);
    await writeFile(other, concatenate([issuer.start(2), issuer.write(job("T-1", "P-1"), 2),
      issuer.receipt(2), issuer.seal(2)]));
    const compared = cli("compare", complete, other);
    assert.equal(compared.status, 2);
    const comparedTotals = compared.rows.find(row => row.kind === "comparison-totals");
    assert.equal(comparedTotals.leftDiagnostics, 0);
    // 断尾文件不能参与正式对读，诊断数累加但不会产出已封册分组。
    const guarded = cli("compare", cut, other);
    assert.equal(guarded.status, 2);
    const guardedTotals = guarded.rows.find(row => row.kind === "comparison-totals");
    assert.equal(guardedTotals.leftDiagnostics, 1);
    assert.equal(guardedTotals.rightDiagnostics, 0);
  });
});

test("trace 在断尾文件上只给查验行且标明不可入账", async () => {
  await sandbox(async folder => {
    const parts = stages();
    const cut = join(folder, "cut.workpack");
    // 收据之后的更正已写入、但最终封册未到：同一作业分别进入已确认与暂收视图。
    await writeFile(cut, concatenate(parts.slice(0, 5)));
    const traced = cli("trace", cut, "NORTH", "P-1", "20261210");
    assert.equal(traced.status, 2);
    const rows = traced.rows.filter(row => row.kind === "inspected");
    assert.deepEqual(rows.map(row => [row.ticket, row.state, row.billable]),
      [["T-1", "verified", false], ["T-2", "verified", false], ["T-1", "pending", false]]);
    assert.equal(rows.find(row => row.state === "verified" && row.ticket === "T-1").cents, fee(1000));
    assert.ok(rows.every(row => row.billable === false));
    assert.equal(traced.rows.at(-1).kind, "trace-totals");
  });
});
