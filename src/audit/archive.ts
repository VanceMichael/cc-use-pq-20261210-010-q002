import { FormatError } from "../wire/bytes.js";
import type { Frame } from "../wire/frame.js";
import { StreamDecoder, type Span, type WireEvent } from "../wire/stream.js";
import { decodeRecord } from "../records/codec.js";
import { WorkRegister, type RegisterView } from "../register/ledger.js";
import { ContinuityProof, MAX_ENTRIES_PER_SHIFT, MAX_ORDINARY_PER_STAGE } from "./proof.js";
import type { StageReceipt } from "../records/model.js";

export const MAX_OPEN_SHIFTS = 32;

interface ReceiptState {
  ordinal: number;
  count: number;
  span: Span;
  proof: string;
  view: RegisterView;
}
interface OpenShift {
  first: Span;
  expected: number;
  broken: boolean;
  proof: ContinuityProof;
  register: WorkRegister;
  optionalCount: number;
  optionalAtReceipt: number;
  /** 距上一张阶段收据的普通凭证数；可选凭证不占阶段额度。 */
  ordinarySinceReceipt: number;
  receipts: ReceiptState[];
}
export interface Notice {
  kind: "notice";
  code: string;
  detail: string;
  span: Span;
  machine?: number;
  sequence?: number;
}
export interface ClosedShift {
  kind: "closed";
  machine: number;
  start: Span;
  seal: Span;
  proof: string;
  entries: number;
  optionalCount: number;
  /** 本册内已验证的阶段收据；最终封册仍是唯一的入账依据。 */
  stages: VerifiedStage[];
  bill: ReturnType<WorkRegister["summary"]>;
}
/** 一张已验证的阶段收据及其覆盖范围的快照。 */
export interface VerifiedStage {
  ordinal: number;
  count: number;
  span: Span;
  proof: string;
  view: RegisterView;
}
/**
 * 断尾回收结果：阶段收据覆盖的作业、阶段之后暂收的作业和最终入账结果各自独立。
 * 没有阶段收据时，全部作业都算暂收；任何情况下 settlement 都不入账。
 */
export interface RecoveredShift {
  kind: "recovered";
  machine: number;
  start: Span;
  /** 已验证阶段收据，按签发顺序排列。 */
  stages: VerifiedStage[];
  /** 最后由阶段收据确认的作业状态。 */
  verified: RegisterView;
  /** 最后一张收据之后暂收、尚未确认的作业状态。 */
  pending: RegisterView;
  /** 最后一张收据覆盖的凭证帧数。 */
  entries: number;
  optionalCount: number;
  optionalPending: number;
  /** 断尾册不能入账。 */
  settlement: { accepted: false; cents: 0; tickets: 0 };
}
export type AuditEvent = Notice | ClosedShift | RecoveredShift;

/** 文件尾部被截断只说明没有后续帧，不等于已收到的内容受损。 */
const TAIL_TRUNCATION = new Set(["BODY_SHORT", "HEADER_SHORT", "PARTIAL_MARKER"]);

function fault(code: string, detail: string, location: Span, frame?: Frame): Notice {
  return { kind: "notice", code, detail, span: location,
    ...(frame ? { machine: frame.header.machine, sequence: frame.header.sequence } : {}) };
}

export interface ArchiveOptions {
  /**
   * 回收模式：对缺少封册的作业册给出已确认、暂收和入账结果。
   * 默认核对只报告 UNSEALED，不把断尾内容带入结果。
   */
  recover?: boolean;
}

export class ArchiveReader {
  readonly decoder = new StreamDecoder();
  private readonly active = new Map<number, OpenShift>();
  private closed = false;

  constructor(private readonly options: ArchiveOptions = {}) {}

  push(chunk: Uint8Array): AuditEvent[] {
    if (this.closed) {
      throw new FormatError("ENDED", "归档已完成读取");
    }
    return this.process(this.decoder.push(chunk));
  }

  finish(): AuditEvent[] {
    if (this.closed) {
      return [];
    }
    this.closed = true;
    const result = this.process(this.decoder.finish());
    for (const [machine, series] of this.active) {
      result.push({ kind: "notice", code: "UNSEALED", detail: "作业册缺少尾部封册凭证",
        span: series.first, machine, sequence: series.expected });
      if (this.options.recover && !series.broken) {
        result.push(this.recovered(machine, series));
      }
    }
    this.active.clear();
    return result;
  }

  /** 断尾回收：没有已验证收据时退回起始状态，全部暂收作业留在 pending。 */
  private recovered(machine: number, series: OpenShift): RecoveredShift {
    const latest = series.receipts[series.receipts.length - 1];
    return {
      kind: "recovered",
      machine,
      start: series.first,
      stages: series.receipts.map(stage => ({ ...stage })),
      verified: latest ? latest.view : series.register.at(1),
      pending: series.register.pending(latest ? latest.count : 1),
      entries: latest?.count ?? 1,
      optionalCount: series.optionalCount,
      optionalPending: series.optionalCount - series.optionalAtReceipt,
      settlement: { accepted: false, cents: 0, tickets: 0 },
    };
  }

  private process(events: WireEvent[]): AuditEvent[] {
    const result: AuditEvent[] = [];
    for (const event of events) {
      if (event.kind === "notice") {
        if (event.machine !== undefined) {
          const affected = this.active.get(event.machine);
          if (affected && !TAIL_TRUNCATION.has(event.code)) {
            affected.broken = true;
          }
        }
        result.push({ kind: "notice", code: event.code, detail: event.detail, span: event.location,
          ...(event.machine !== undefined ? { machine: event.machine, sequence: event.sequence } : {}) });
        continue;
      }
      const next = this.frame(event.value, event.location);
      if (next) {
        result.push(next);
      }
    }
    return result;
  }

  private frame(frame: Frame, span: Span): AuditEvent | undefined {
    const { machine, sequence } = frame.header;
    const state = this.active.get(machine);
    let data;
    try {
      data = decodeRecord(frame);
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      if (state) {
        state.broken = true;
      }
      return fault(error.code, error.message, span, frame);
    }
    if (data.kind === "shift") {
      if (sequence !== 1) {
        if (state) {
          state.broken = true;
        }
        return fault("SHIFT_SEQUENCE", "作业册须从第一张凭证开始", span, frame);
      }
      if (!state && this.active.size >= MAX_OPEN_SHIFTS) {
        return fault("SHIFT_LIMIT", "同时接收的未封作业册过多", span, frame);
      }
      const proof = new ContinuityProof();
      proof.append(frame);
      this.active.set(machine, { first: span, expected: 2, broken: false, proof,
        register: new WorkRegister(data), optionalCount: 0, optionalAtReceipt: 0, ordinarySinceReceipt: 0,
        receipts: [] });
      return state ? fault("DISPLACED_SHIFT", "前一册未完成，已从新作业册重新接收", state.first, frame) : undefined;
    }
    if (!state) {
      return fault("NO_SHIFT", "未找到相应设备的起始凭证", span, frame);
    }
    if (data.kind === "seal") {
      this.active.delete(machine);
      if (state.broken || sequence !== state.expected || !state.proof.matches(data.count, data.proof)) {
        return fault("SEAL_MISMATCH", "作业册不连续或封册证明不匹配，不计入账单", span, frame);
      }
      return { kind: "closed", machine, start: state.first, seal: span, proof: Buffer.from(data.proof).toString("hex"),
        entries: data.count, optionalCount: state.optionalCount, stages: state.receipts.map(stage => ({ ...stage })),
        bill: state.register.summary() };
    }
    if (state.broken) {
      return fault("ISOLATED", "所在作业册因前序来件不连续被隔离", span, frame);
    }
    if (sequence !== state.expected || state.proof.count >= MAX_ENTRIES_PER_SHIFT) {
      state.broken = true;
      return fault("SEQUENCE", "凭证序号不连续或单册条数超限", span, frame);
    }
    if (data.kind === "stage") {
      return this.stage(state, data, sequence, frame, span);
    }
    try {
      const receipt = { sequence, revision: frame.header.revision, span };
      if (data.kind === "job" || data.kind === "correction") {
        state.register.set(data, receipt);
        state.ordinarySinceReceipt++;
      } else if (data.kind === "void") {
        state.register.cancel(data, receipt);
        state.ordinarySinceReceipt++;
      } else {
        state.optionalCount++;
      }
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      state.broken = true;
      return fault(error.code, error.message, span, frame);
    }
    state.expected++;
    state.proof.append(frame);
    return undefined;
  }

  /** 阶段收据仍计入本册连续链，但不封册；只有摘要、序号与覆盖范围一致时才成为证据。 */
  private stage(state: OpenShift, data: StageReceipt, sequence: number, frame: Frame, span: Span): AuditEvent | undefined {
    const covered = sequence - 1;
    const previous = state.receipts[state.receipts.length - 1];
    const ordinal = previous ? previous.ordinal + 1 : 1;
    const invalid = data.count !== covered || data.ordinal !== ordinal || !state.proof.matches(data.count, data.proof)
      ? "STAGE_MISMATCH"
      : state.ordinarySinceReceipt < 1 || state.ordinarySinceReceipt > MAX_ORDINARY_PER_STAGE
        ? "STAGE_LIMIT"
        : undefined;
    if (invalid) {
      if (invalid === "STAGE_MISMATCH") {
        state.broken = true;
      }
      state.expected++;
      state.proof.append(frame);
      return fault(invalid, invalid === "STAGE_LIMIT"
        ? "阶段收据覆盖的普通凭证数超出上限，不作为证据"
        : "阶段收据与已核对内容不一致，不作为证据", span, frame);
    }
    state.receipts.push({ ordinal: data.ordinal, count: data.count, span,
      proof: Buffer.from(data.proof).toString("hex"), view: state.register.at(data.count) });
    state.optionalAtReceipt = state.optionalCount;
    state.ordinarySinceReceipt = 0;
    state.expected++;
    state.proof.append(frame);
    return undefined;
  }
}
