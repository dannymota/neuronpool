import Ops, { type OpsCell } from "@/pages/ops";
import { appPage } from "./view";

export function federationOpsPageHtml(rows: OpsCell[][]): string {
  return appPage(
    "ops",
    Ops,
    {
      title: "Partner Servers",
      intro: "Other NeuronPool servers this one sends work to, checked every hour. Nothing is paid from here. Partners bill the key used to reach them.",
      columns: ["Address", "Server", "Models", "Last check", "Checked", "Jobs", "Total", "Their share", "Last job"],
      rows,
      empty: "Add Partners With POST /v1/federation/peers",
    },
    "Partner Servers",
  );
}
