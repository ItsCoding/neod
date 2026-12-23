import type { ComposeIssue, RiskCode } from "@neo/shared";

// The words of each flag are shared: the server names a flag by the same title in the deploy log.
export { RISK_TEXT } from "@neo/shared";

/** `published_ports` is informational: neo strips them, so they need no acknowledgement. */
export const needsAcknowledgement = (risk: RiskCode) =>
	risk !== "published_ports";

export const errorsOf = (issues: ComposeIssue[]) =>
	issues.filter((i) => i.severity === "error");
