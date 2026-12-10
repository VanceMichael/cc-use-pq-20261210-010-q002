import { FormatError } from "../wire/bytes.js";
import { decodeFrame } from "../wire/frame.js";
import { issue } from "../records/codec.js";
import type { Record, Shift } from "../records/model.js";
import { ContinuityProof, MAX_ENTRIES_PER_SHIFT, MAX_ORDINARY_PER_STAGE } from "./proof.js";
import { WorkRegister } from "../register/ledger.js";

type Ordinary = Exclude<Record, { kind: "shift" | "seal" | "stage" }>;

export class ShiftIssuer {
  private readonly proof = new ContinuityProof();
  private readonly register: WorkRegister;
  private sequence = 1;
  private stage: "new" | "open" | "sealed" = "new";
  private receiptOrdinal = 0;
  private ordinarySinceReceipt = 0;

  constructor(readonly machine: number, readonly work: Shift) {
    this.register = new WorkRegister(work);
  }

  start(revision: 1 | 2): Uint8Array {
    if (this.stage !== "new") {
      throw new FormatError("ISSUER_OPEN", "本册已开启");
    }
    const output = this.append(this.work, revision);
    this.stage = "open";
    return output;
  }

  write(value: Ordinary, revision: 1 | 2): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "只允许向未封作业册签发凭证");
    }
    if (this.proof.count >= MAX_ENTRIES_PER_SHIFT) {
      throw new FormatError("ENTRY_LIMIT", "本册凭证数超限");
    }
    if (this.ordinarySinceReceipt >= MAX_ORDINARY_PER_STAGE) {
      throw new FormatError("STAGE_REQUIRED", "须先签发阶段收据才能继续签发普通凭证");
    }
    const bytes = issue(value, this.machine, this.sequence, revision);
    const receipt = { revision, sequence: this.sequence, span: { start: 0, end: bytes.length } };
    if (value.kind === "job" || value.kind === "correction") {
      this.register.set(value, receipt);
    } else if (value.kind === "void") {
      this.register.cancel(value, receipt);
    }
    this.commit(bytes);
    this.ordinarySinceReceipt++;
    return bytes;
  }

  /**
   * 签发阶段性收据：证明截至此前的全部凭证，作业册仍保持开启。
   * 每张收据至多覆盖 MAX_ORDINARY_PER_STAGE 张普通凭证；可选凭证不占额度。
   */
  receipt(revision: 1 | 2): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "没有可签发收据的作业");
    }
    if (this.ordinarySinceReceipt === 0) {
      throw new FormatError("STAGE_EMPTY", "自上一张阶段收据后没有新的普通凭证");
    }
    if (this.ordinarySinceReceipt > MAX_ORDINARY_PER_STAGE) {
      throw new FormatError("STAGE_LIMIT", "阶段收据覆盖的普通凭证数超出上限");
    }
    if (this.proof.count >= MAX_ENTRIES_PER_SHIFT) {
      throw new FormatError("ENTRY_LIMIT", "本册凭证数超限");
    }
    this.receiptOrdinal++;
    const value = { kind: "stage", count: this.proof.count, ordinal: this.receiptOrdinal,
      proof: this.proof.snapshot() } as const;
    const bytes = issue(value, this.machine, this.sequence, revision);
    this.commit(bytes);
    this.ordinarySinceReceipt = 0;
    return bytes;
  }

  seal(revision: 1 | 2): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "没有可封册的作业");
    }
    const value = { kind: "seal", count: this.proof.count, proof: this.proof.snapshot() } as const;
    const output = issue(value, this.machine, this.sequence, revision);
    this.stage = "sealed";
    return output;
  }

  private append(value: Shift, revision: 1 | 2): Uint8Array {
    const bytes = issue(value, this.machine, this.sequence, revision);
    this.commit(bytes);
    return bytes;
  }

  private commit(bytes: Uint8Array): void {
    this.proof.append(decodeFrame(bytes));
    this.sequence++;
  }
}
