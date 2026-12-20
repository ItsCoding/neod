import { expect, it } from "vitest";

// `checked` lives in claude-procedure.ts, so the approvals router loads whichever router is imported first. Before, it
// imported `checked` from terminal-claude.ts, which imports the approvals router: loading the approvals router first threw a
// ReferenceError (a temporal dead zone) at `router({ approvals })`.
it("loads the approvals router first, and then the chat view's router", async () => {
	const approvals = await import("./terminal-claude-approvals.js");
	const claude = await import("./terminal-claude.js");
	expect(approvals.terminalClaudeApprovalsRouter).toBeDefined();
	expect(claude.terminalClaudeRouter).toBeDefined();
});
