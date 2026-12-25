import {
	NeoError,
	SshServerAddInput,
	SshServerClaude,
	SshServerIdInput,
	SshServerInstallKeyInput,
	SshServerKeyInput,
	SshServerPasswordInput,
	SshServerProbeInput,
	SshServerProbeResult,
	SshServerPublicKey,
	SshServerRemoveInput,
	SshServerRemoveResult,
	SshServerTestResult,
	SshServerTrustInput,
	SshServerUpdateInput,
	SshServerUpdateResult,
	SshServerView,
	SshServerVsCode,
} from "@neo/shared";
import { z } from "zod";
import { actorName } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	criticalStep,
	isPanelSession,
	router,
	terminalShellProcedure,
} from "../trpc.js";

// Saved ssh servers (Terminal > Servers). Every call is the panel's only: no API token and no Assistant run. A change obeys the
// terminal's transport rule, and the ones that trust a host key, put a key on a server or touch a saved password also ask for
// the password and code again. No output has a field for a password or a private key.

const PANEL_ONLY = "Saved servers are not available to the Assistant.";

function guard(ctx: Context): void {
	if (!isPanelSession(ctx)) throw new NeoError("FORBIDDEN", PANEL_ONLY);
	if (!ctx.deps.config.features.includes("terminal"))
		throw new NeoError("UNAVAILABLE", "The terminal is not enabled");
}

const read = authedProcedure.use(({ ctx, next }) => {
	guard(ctx);
	return next();
});
const act = terminalShellProcedure.use(({ ctx, next }) => {
	guard(ctx);
	return next();
});
const critical = act.use(criticalStep);

function serviceOf(ctx: Context) {
	const service = ctx.services.sshServers;
	if (!service)
		throw new NeoError("UNAVAILABLE", "Saved servers are not available");
	return service;
}

function claudeOf(ctx: Context) {
	const service = ctx.services.claudeServers;
	if (!service)
		throw new NeoError(
			"UNAVAILABLE",
			"Claude Code is not available for saved servers on this host",
		);
	return service;
}

function vscodeOf(ctx: Context) {
	const features = ctx.deps.config.features;
	const service = ctx.services.vscodeServers;
	if (
		!service ||
		!features.includes("vscode") ||
		!features.includes("terminal.servers")
	)
		throw new NeoError(
			"UNAVAILABLE",
			"VS Code is not available for saved servers on this host",
		);
	return service;
}

const who = (ctx: Context) => ({ actor: actorName(ctx), ip: ctx.ip });

export const sshServersRouter = router({
	list: read
		.output(z.array(SshServerView))
		.query(({ ctx }) => serviceOf(ctx).list()),
	get: read
		.input(SshServerIdInput)
		.output(SshServerView)
		.query(({ ctx, input }) => serviceOf(ctx).get(input.id)),
	publicKey: read
		.input(SshServerIdInput)
		.output(SshServerPublicKey)
		.query(({ ctx, input }) => serviceOf(ctx).publicKey(input.id)),

	probe: act
		.input(SshServerProbeInput)
		.output(SshServerProbeResult)
		.mutation(({ ctx, input }) => serviceOf(ctx).probe(input)),
	add: critical
		.input(SshServerAddInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) => serviceOf(ctx).add(input, who(ctx))),
	update: act
		.input(SshServerUpdateInput)
		.output(SshServerUpdateResult)
		.mutation(({ ctx, input }) => serviceOf(ctx).update(input, who(ctx))),
	trustHostKey: critical
		.input(SshServerTrustInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) => serviceOf(ctx).trustHostKey(input, who(ctx))),
	installKey: critical
		.input(SshServerInstallKeyInput)
		.output(SshServerView)
		.mutation(({ ctx, input, signal }) =>
			serviceOf(ctx).installKey(input, who(ctx), signal),
		),
	chooseKey: critical
		.input(SshServerKeyInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) => serviceOf(ctx).chooseKey(input, who(ctx))),
	useKeyInstead: critical
		.input(SshServerIdInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) =>
			serviceOf(ctx).useKeyInstead(input.id, who(ctx)),
		),
	test: act
		.input(SshServerIdInput)
		.output(SshServerTestResult)
		.mutation(({ ctx, input, signal }) =>
			serviceOf(ctx).test(input.id, who(ctx), signal),
		),
	setPassword: critical
		.input(SshServerPasswordInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) => serviceOf(ctx).setPassword(input, who(ctx))),
	removePassword: critical
		.input(SshServerIdInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) =>
			serviceOf(ctx).removePassword(input.id, who(ctx)),
		),
	retryPassword: critical
		.input(SshServerIdInput)
		.output(SshServerView)
		.mutation(({ ctx, input }) =>
			serviceOf(ctx).retryPassword(input.id, who(ctx)),
		),
	remove: critical
		.input(SshServerRemoveInput)
		.output(SshServerRemoveResult)
		.mutation(({ ctx, input }) => serviceOf(ctx).remove(input, who(ctx))),

	// "Claude Code" in a server's details: state, push and the chat view, off until the owner switches it on.
	claude: act
		.input(SshServerIdInput.extend({ look: z.boolean().optional() }))
		.output(SshServerClaude)
		.query(({ ctx, input }) =>
			claudeOf(ctx).view(input.id, { look: input.look }),
		),
	claudeOn: critical
		.input(SshServerIdInput)
		.output(SshServerClaude)
		.mutation(({ ctx, input }) => claudeOf(ctx).enable(input.id, who(ctx))),
	claudeUpdate: critical
		.input(SshServerIdInput)
		.output(SshServerClaude)
		.mutation(({ ctx, input }) => claudeOf(ctx).update(input.id, who(ctx))),
	claudeOff: critical
		.input(SshServerIdInput)
		.output(SshServerClaude)
		.mutation(({ ctx, input }) => claudeOf(ctx).disable(input.id, who(ctx))),

	// "VS Code" in a server's details: off until the owner switches it on.
	vscode: act
		.input(SshServerIdInput)
		.output(SshServerVsCode)
		.query(({ ctx, input }) => vscodeOf(ctx).view(input.id)),
	vscodeOn: critical
		.input(SshServerIdInput)
		.output(SshServerVsCode)
		.mutation(({ ctx, input }) => vscodeOf(ctx).enable(input.id, who(ctx))),
	vscodeOff: critical
		.input(SshServerIdInput)
		.output(SshServerVsCode)
		.mutation(({ ctx, input }) => vscodeOf(ctx).disable(input.id, who(ctx))),
});
