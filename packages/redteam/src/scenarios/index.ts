import { authBypass } from "./auth-bypass";
import { challengeReplay } from "./challenge-replay";
import { claimRace } from "./claim-race";
import { fieldSmuggling } from "./field-smuggling";
import { ledgerRace } from "./ledger-race";
import { opsFailClosed } from "./ops-fail-closed";
import { quotaEvasion } from "./quota-evasion";
import { rateLimitEvasion } from "./rate-limit-evasion";
import { sealedTamper } from "./sealed-tamper";
import type { Scenario } from "../types";

export const SCENARIOS: Scenario[] = [
  authBypass,
  claimRace,
  sealedTamper,
  challengeReplay,
  quotaEvasion,
  fieldSmuggling,
  rateLimitEvasion,
  ledgerRace,
  opsFailClosed,
];
