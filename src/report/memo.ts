import type { ClosedShift, RecoveredShift } from "../audit/archive.js";
import type { TicketView } from "../register/ledger.js";

export interface TraceRow {
  machine: number;
  station: string;
  day: number;
  ticket: string;
  proof: string;
  source: { start: number; end: number };
  opening: { start: number; end: number };
  effect: { start: number; end: number };
  seal: { start: number; end: number };
  withdrawn: boolean;
  cents: number;
}

export interface TraceQuery {
  station: string;
  plot: string;
  day?: number;
}

function row(machine: number, station: string, day: number, state: TicketView, proof: string,
             source: { start: number; end: number }, seal: { start: number; end: number }): TraceRow {
  return {
    machine,
    station,
    day,
    ticket: state.ticket,
    proof,
    source,
    opening: state.opened.span,
    effect: (state.voided ?? state.effective).span,
    seal,
    withdrawn: Boolean(state.voided),
    cents: state.voided ? 0 : state.feeCents,
  };
}

function matches(query: TraceQuery, station: string, day: number): boolean {
  return query.station === station && (query.day === undefined || query.day === day);
}

export function matchesTrace(query: TraceQuery, shift: ClosedShift): boolean {
  return matches(query, shift.bill.station, shift.bill.day);
}

export function originRows(query: TraceQuery, shift: ClosedShift): TraceRow[] {
  if (!matchesTrace(query, shift)) {
    return [];
  }
  const result: TraceRow[] = [];
  for (const state of shift.bill.tickets) {
    if (state.plot !== query.plot) {
      continue;
    }
    result.push(row(shift.machine, shift.bill.station, shift.bill.day, state, shift.proof, shift.start, shift.seal));
  }
  return result;
}

export interface RecoveredTraceRow extends TraceRow {
  /** verified：已被阶段收据确认；pending：最后一张收据之后暂收、尚未确认。 */
  state: "verified" | "pending";
  /** 对应的已验证阶段收据序号；暂收且早于收据的作业沿用最后一张收据序号。 */
  stage: number;
  /** 断尾册的所有查验行均不入账。 */
  billable: false;
}

/**
 * 断尾册的查验行。阶段收据覆盖的作业与之后暂收的作业分别列出；
 * 两者都只出现在查验结果，不产生正式费用。
 */
export function recoveredRows(query: TraceQuery, shift: RecoveredShift): RecoveredTraceRow[] {
  const { station, day } = shift.verified;
  if (!matches(query, station, day)) {
    return [];
  }
  const latest = shift.stages[shift.stages.length - 1];
  const result: RecoveredTraceRow[] = [];
  for (const state of shift.verified.tickets) {
    if (state.plot === query.plot && latest) {
      result.push({ ...row(shift.machine, station, day, state, latest.proof, shift.start, latest.span),
        state: "verified", stage: latest.ordinal, billable: false });
    }
  }
  for (const state of shift.pending.tickets) {
    if (state.plot === query.plot) {
      result.push({ ...row(shift.machine, station, day, state, latest?.proof ?? "", shift.start,
        latest?.span ?? shift.start),
        state: "pending", stage: latest?.ordinal ?? 0, billable: false });
    }
  }
  return result;
}
