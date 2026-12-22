export class JobGoneError extends Error {
  constructor(
    readonly jobId: string,
    readonly status: number,
  ) {
    super(`job_gone ${jobId} (${status})`);
    this.name = "JobGoneError";
  }
}

export class AnswerStoppedError extends JobGoneError {
  constructor(jobId: string) {
    super(jobId, 200);
    this.name = "AnswerStoppedError";
  }
}

export function isJobGoneStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 409;
}
