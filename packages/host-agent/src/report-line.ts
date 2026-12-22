import type { LibraryReport } from "@neuronpool/shared";
import type { LibraryKnown } from "./client";

export class ReportLine {
  private reported = "[]";
  private seq = 0;
  private heardSeq = 0;
  private staleUpTo = 0;

  constructor(private readonly run: number = Date.now()) {}

  next(rev: number, report: LibraryReport[]): LibraryKnown {
    if (JSON.stringify(report) === this.reported) return { rev, report: null };
    this.seq += 1;
    return { rev, report, order: [this.run, this.seq] };
  }

  heard(sent: LibraryKnown | undefined, listChanged: boolean): void {
    const seq = sent?.report && sent.order ? sent.order[1] : 0;
    if (seq > Math.max(this.heardSeq, this.staleUpTo)) {
      this.heardSeq = seq;
      this.reported = JSON.stringify(sent!.report);
    }
    if (listChanged) {
      this.staleUpTo = this.seq;
      this.reported = "";
    }
  }
}
