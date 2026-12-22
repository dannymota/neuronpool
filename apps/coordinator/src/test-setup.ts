import os from "node:os";
import path from "node:path";
import { beforeEach } from "vitest";
import { answerSample } from "./jobs/answer-sample";

process.env.NEURONPOOL_KEYSTORE = "file";
process.env.NEURONPOOL_KEYS_DIR = path.join(os.tmpdir(), `np-test-keys-${process.pid}`);

beforeEach(() => {
  answerSample.rate = 0;
});
