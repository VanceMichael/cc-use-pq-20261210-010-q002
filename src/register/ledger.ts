import { FormatError } from "../wire/bytes.js";
import type { Span } from "../wire/stream.js";
import { applicableFee, type EntryRecord, type Shift, type Void } from "../records/model.js";

export interface Receipt {
  sequence: number;
  revision: number;
  span: Span;
}
interface Revision {
  value: EntryRecord;
  receipt: Receipt;
}
interface Ticket {
  opened: Receipt;
  revisions: Revision[];
  voided?: Receipt;
}
export interface TicketView {
  ticket: string;
  opened: Receipt;
  effective: Receipt;
  voided: Receipt | null;
  operation: EntryRecord["operation"];
  plot: string;
  areaMilli: number;
  feeCents: number;
  minutes: number;
  note?: string;
}
export interface RegisterView {
  station: string;
  day: number;
  operator: string;
  totalCents: number;
  activeTickets: number;
  voidedTickets: number;
  plots: { plot: string; areaMilli: number; minutes: number; feeCents: number }[];
  tickets: TicketView[];
}
export const MAX_TICKETS_PER_SHIFT = 4000;

function fail(code: string, ticket: string, reason: string): never {
  throw new FormatError(code, ticket + "：" + reason);
}

function currentRevision(state: Ticket): Revision {
  return state.revisions[state.revisions.length - 1]!;
}

function revisionAt(state: Ticket, cutoff: number): Revision | undefined {
  for (let index = state.revisions.length - 1; index >= 0; index--) {
    const revision = state.revisions[index]!;
    if (revision.receipt.sequence <= cutoff) {
      return revision;
    }
  }
  return undefined;
}

function changedAfter(state: Ticket, cutoff: number): boolean {
  return state.opened.sequence > cutoff ||
    currentRevision(state).receipt.sequence > cutoff ||
    (state.voided !== undefined && state.voided.sequence > cutoff);
}

function summarize(shift: Shift, rows: TicketView[]): RegisterView {
  const active = rows.filter(row => row.voided === null);
  const plots = new Map<string, { areaMilli: number; minutes: number; feeCents: number }>();
  for (const row of active) {
    const aggregate = plots.get(row.plot) ?? { areaMilli: 0, minutes: 0, feeCents: 0 };
    aggregate.areaMilli += row.areaMilli;
    aggregate.minutes += row.minutes;
    aggregate.feeCents += row.feeCents;
    plots.set(row.plot, aggregate);
  }
  return {
    station: shift.station,
    day: shift.day,
    operator: shift.operator,
    totalCents: active.reduce((sum, row) => sum + row.feeCents, 0),
    activeTickets: active.length,
    voidedTickets: rows.length - active.length,
    plots: [...plots].sort(([a], [b]) => a.localeCompare(b, "en")).map(([plot, totals]) => ({ plot, ...totals })),
    tickets: [...rows].sort((a, b) => a.ticket.localeCompare(b.ticket, "en")),
  };
}

function viewOf(value: EntryRecord, opened: Receipt, effective: Receipt, voided: Receipt | null): TicketView {
  return {
    ticket: value.ticket,
    opened,
    effective,
    voided,
    operation: value.operation,
    plot: value.plot,
    areaMilli: value.areaMilli,
    feeCents: value.feeCents,
    minutes: value.minutes,
    ...(value.note !== undefined ? { note: value.note } : {}),
  };
}

export class WorkRegister {
  private readonly entries = new Map<string, Ticket>();
  constructor(readonly shift: Shift) {}

  set(value: EntryRecord, receipt: Receipt): void {
    if (value.feeCents !== applicableFee(this.shift, value)) {
      fail("TARIFF", value.ticket, "金额与本册费率和登记面积不符");
    }
    const previous = this.entries.get(value.ticket);
    if (value.kind === "job") {
      if (previous) {
        fail("TICKET_EXISTS", value.ticket, "作业编号已登记");
      }
      if (this.entries.size >= MAX_TICKETS_PER_SHIFT) {
        fail("TICKET_LIMIT", value.ticket, "本册作业数超限");
      }
      this.entries.set(value.ticket, { opened: receipt, revisions: [{ value, receipt }] });
      return;
    }
    if (!previous || previous.voided || value.previousSequence !== currentRevision(previous).receipt.sequence) {
      fail("CORRECTION_REF", value.ticket, "更正必须指向仍有效的最近一张凭证");
    }
    const effective = currentRevision(previous).value;
    if (value.plot !== effective.plot || value.operation !== effective.operation) {
      fail("CORRECTION_SCOPE", value.ticket, "更正不能改变原地块或工种");
    }
    previous.revisions.push({ value, receipt });
  }

  cancel(value: Void, receipt: Receipt): void {
    const previous = this.entries.get(value.ticket);
    if (!previous || previous.voided || value.previousSequence !== currentRevision(previous).receipt.sequence) {
      fail("VOID_REF", value.ticket, "撤销必须指向仍有效的最近一张凭证");
    }
    previous.voided = receipt;
  }

  /** 当前有效状态；完整封册入账时使用。 */
  summary(): RegisterView {
    const rows = [...this.entries.values()].map(state => {
      const revision = currentRevision(state);
      return viewOf(revision.value, state.opened, revision.receipt, state.voided ?? null);
    });
    return summarize(this.shift, rows);
  }

  /** 截止到某一张已确认凭证序号时，各作业的有效状态。 */
  at(cutoff: number): RegisterView {
    const rows: TicketView[] = [];
    for (const state of this.entries.values()) {
      const revision = revisionAt(state, cutoff);
      if (!revision) {
        continue;
      }
      const voided = state.voided && state.voided.sequence <= cutoff ? state.voided : null;
      rows.push(viewOf(revision.value, state.opened, revision.receipt, voided));
    }
    return summarize(this.shift, rows);
  }

  /** 在截止点之后仍有变化的作业：阶段之后暂收、尚未确认的视图。 */
  pending(cutoff: number): RegisterView {
    const rows: TicketView[] = [];
    for (const state of this.entries.values()) {
      if (!changedAfter(state, cutoff)) {
        continue;
      }
      const revision = currentRevision(state);
      rows.push(viewOf(revision.value, state.opened, revision.receipt, state.voided ?? null));
    }
    return summarize(this.shift, rows);
  }
}
