import { createAgent, registerTools } from "@ui-sdk/react/agent";

const FILLS_IN = new Set(["setValue", "clear", "open", "close", "select", "focus"]);

registerTools(createAgent(), {
  allow: (step) => FILLS_IN.has(step.action) || confirm(`Let your AI assistant do this? ${[step.action, ...(step.args ?? [])].join(" ")}`),
});
