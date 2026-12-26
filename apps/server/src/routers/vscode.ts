import {
	isServerTarget,
	NeoError,
	VsCodeControlInput,
	VsCodeFolder,
	VsCodeOpenResult,
	VsCodeSessionStatus,
	VsCodeSettings,
	VsCodeStatusInput,
	VsCodeWindowCloseInput,
	VsCodeWindowCloseResult,
	VsCodeWindowInput,
	VsCodeWindowLease,
	vscodeOpenPath,
} from "@neo/shared";
import { checkAccess } from "../access/enforce.js";
import { vscodeShellApp } from "../access/route-access.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	isPanelSession,
	requireTerminalShell,
	router,
	terminalShellProcedure,
} from "../trpc.js";
import {
	refusalOf,
	type VsCodeMachine,
	type VsCodeService,
} from "../vscode/service.js";
import { readVsCodeSettings, writeVsCodeSettings } from "../vscode/settings.js";
import { featureOn } from "./machines.js";

// "Open in VS Code" (docs/superpowers/specs/vscode-as-built.md). A server on a machine is a shell and the files of its
// login user, so starting, stopping and opening one follow the terminal's rules: the transport rule,
// the CSRF token, and (for what changes something) the controller of the session.
// A saved ssh server follows the same rules; it is the panel's only (no API token, no Assistant run), needs `terminal.servers`
// and its own "VS Code" switch (`vscode/servers.ts`).

function vscodeOf(ctx: Context): VsCodeService {
	const features = ctx.deps.config.features;
	if (!features.includes("vscode") || !features.includes("terminal"))
		throw new NeoError("UNAVAILABLE", "VS Code is not enabled");
	const service = ctx.services.vscode;
	if (!service) throw new NeoError("UNAVAILABLE", "VS Code is not enabled");
	return service;
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

/** What the server of this target needs on top of VS Code itself: a saved server, or a machine. */
function assertTarget(ctx: Context, target: string, vm: boolean): void {
	const features = ctx.deps.config.features;
	if (isServerTarget(target)) {
		if (!isPanelSession(ctx))
			throw new NeoError(
				"FORBIDDEN",
				"Saved servers are not available to the Assistant.",
			);
		if (!features.includes("terminal.servers"))
			throw new NeoError("UNAVAILABLE", "Saved servers are not enabled");
		return;
	}
	if (vm && !features.includes("terminal.vms"))
		throw new NeoError(
			"UNAVAILABLE",
			"Sessions on machines are not available (terminal.vms is off)",
		);
}

/**
 * VS Code is a shell: of this host, or of another computer. The network that asks needs full access to that terminal (a
 * refusal is audited like one of the policy).
 */
function assertShellLevel(ctx: Context, ownerId: string): void {
	const app = vscodeShellApp(ownerId);
	try {
		checkAccess(ctx, app, "change");
	} catch (error) {
		ctx.services.access?.refused(
			`${app} change`,
			ctx.ip,
			auditActor(ctx).actor,
		);
		throw error;
	}
}

/**
 * Whether `device`, as the call names it, controls this session for this caller: it is the controller, and no other neod
 * session attached it.
 */
const controls = (
	ctx: Context,
	session: { id: string; controller: { device: { id: string } } | null },
	device: string | undefined,
): boolean =>
	device !== undefined &&
	session.controller?.device.id === device &&
	(ctx.terminal.signInOf(session.id, device) ?? ctx.session?.id) ===
		ctx.session?.id;

/** The session and its machine; with `control`, only the device that controls the session passes. */
function sessionOf(
	ctx: Context,
	input: { sessionId: string; device?: string },
	control: boolean,
): { target: string } {
	const session = ctx.terminal.get(input.sessionId);
	if (!session) throw new NeoError("NOT_FOUND", "There is no such session");
	if (session.state === "ended")
		throw new NeoError("CONFLICT", "That session has ended");
	assertTarget(ctx, session.target, session.target !== "host");
	if (control) assertShellLevel(ctx, session.target);
	if (control && !controls(ctx, session, input.device))
		throw new NeoError(
			"FORBIDDEN",
			"This device only watches the session (or another device took it over); take it over to use VS Code",
		);
	return { target: session.target };
}

/** Why the editor in neo cannot be started now, or null. The desktop opens it, so the desktop's own conditions apply. */
function inNeoReason(ctx: Context, machine: VsCodeMachine): string | null {
	const features = ctx.deps.config.features;
	// a saved server's own reason first: it says where the switch is. A silent one can still be pressed: that tries it.
	const refusal = refusalOf(machine);
	if (machine.server && refusal) return refusal;
	if (
		!features.includes("gateway") ||
		!features.includes("desktop") ||
		!features.includes("desktop.services") ||
		!ctx.services.desktop
	)
		return "VS Code in neod needs the Desktop view and the gateway (the features desktop, desktop.services and gateway)";
	if (!ctx.services.gateway?.names())
		return "Set up the gateway first (Settings > Names & DNS): VS Code in neod is served through it";
	if (ctx.policy.transportMode() !== "gateway")
		return "VS Code in neod needs the panel locked to the gateway (Settings > Names & DNS)";
	return refusal;
}

/**
 * The gate of the ticket for a VS Code route, asked by the Desktop view's generic `desktop.services.open` (the one place a
 * ticket for any route is made, so also the one for deep links, windows restored by a reload, "open in a new tab" and the
 * address bar of the Browser app). It applies what `vscode.open` applies: the feature flags (and `terminal.vms` for a
 * machine), the terminal's transport rule (refusals audited), a running server, and the controller rule (the
 * calling device controls a live terminal session on that very machine: a device that only watches cannot open it). The open
 * is audited as `vscode.open`. Returns when the grant may last until: the end of the neo session.
 */
export function gateVsCodeTicket(
	ctx: Context & { session: NonNullable<Context["session"]> },
	ownerId: string,
	device: string | undefined,
): number {
	requireTerminalShell(ctx);
	const service = vscodeOf(ctx);
	const machine = service.machineOfOwner(ownerId);
	if (!machine)
		throw new NeoError("NOT_FOUND", "That app is not a desktop-only app");
	assertTarget(ctx, machine.target, machine.vm);
	assertShellLevel(ctx, machine.ownerId);
	if (machine.server?.off)
		throw new NeoError("CONFLICT", "VS Code is not running on this machine");
	service.running(machine.target);
	const controlled = ctx.terminal
		.list()
		.some(
			(s) =>
				s.state !== "ended" &&
				s.target === machine.target &&
				controls(ctx, s, device),
		);
	if (!controlled)
		throw new NeoError(
			"FORBIDDEN",
			"Only the device that controls a terminal session on this machine can open VS Code; take a session over first",
		);
	audit(ctx, "vscode.open", `${machine.label} as ${machine.user}`);
	return ctx.session.expiresAt;
}

/**
 * The server behind a VS Code route, for a window's lease or close: `ownerId` always, `machine` while it is known. null: no
 * such route (the server is gone already). A machine's route needs `terminal.vms`, like everywhere else.
 */
function windowOwner(
	ctx: Context,
	service: VsCodeService,
	routeId: string,
): { ownerId: string; machine: VsCodeMachine } | null {
	const route = ctx.services.gateway?.routes().find((r) => r.id === routeId);
	if (route?.owner.kind !== "vscode") return null;
	const machine = service.machineOfOwner(route.owner.id);
	if (!machine) return null;
	assertTarget(ctx, machine.target, machine.vm);
	return { ownerId: route.owner.id, machine };
}

async function statusOf(
	ctx: Context,
	service: VsCodeService,
	target: string,
	withFolder?: { sessionId: string },
) {
	const machine = service.describe(target);
	const instance = await service.status(target);
	return VsCodeSessionStatus.parse({
		target,
		machineLabel: machine.label,
		user: machine.user,
		ssh: machine.ssh,
		folder: withFolder
			? await service.folder(withFolder.sessionId, target)
			: null,
		inNeo: (() => {
			const reason = inNeoReason(ctx, machine);
			return { ok: reason === null, reason };
		})(),
		instance,
	});
}

export const vscodeRouter = router({
	/** The server of a session's machine and what could be done with it. No ssh call except the first look after a restart. */
	status: authedProcedure
		.input(VsCodeStatusInput)
		.output(VsCodeSessionStatus)
		.query(({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const { target } = sessionOf(ctx, input, false);
			return statusOf(ctx, service, target);
		}),

	/** The session's current directory on its machine (for the "On this computer" link). It reads the session, so the terminal's rules apply. */
	folder: terminalShellProcedure
		.input(VsCodeStatusInput)
		.output(VsCodeFolder)
		.query(async ({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const { target } = sessionOf(ctx, input, false);
			assertShellLevel(ctx, target);
			return { folder: await service.folder(input.sessionId, target) };
		}),

	/** Starts (or finds) the server; answers at once, `status` shows the progress. */
	start: terminalShellProcedure
		.input(VsCodeControlInput)
		.output(VsCodeSessionStatus)
		.mutation(async ({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const { target } = sessionOf(ctx, input, true);
			const machine = service.describe(target);
			const reason = inNeoReason(ctx, machine);
			if (reason) throw new NeoError("UNAVAILABLE", reason);
			await service.start(target, { ...auditActor(ctx), ip: ctx.ip });
			return statusOf(ctx, service, target);
		}),

	/** Stops the server of the session's machine. */
	stop: terminalShellProcedure
		.input(VsCodeControlInput)
		.output(VsCodeSessionStatus)
		.mutation(async ({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const { target } = sessionOf(ctx, input, true);
			await service.stop(target, { ...auditActor(ctx), ip: ctx.ip });
			return statusOf(ctx, service, target);
		}),

	/** The route to open and the path (with the session's folder) to open it at; audited. The desktop then asks for the ticket. */
	open: terminalShellProcedure
		.input(VsCodeControlInput)
		.output(VsCodeOpenResult)
		.mutation(async ({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const { target } = sessionOf(ctx, input, true);
			const { routeId } = service.running(target);
			const folder = await service.folder(input.sessionId, target);
			// Names the route and the path only; nobody gets in with it. The opening itself (the ticket, `gateVsCodeTicket`)
			// is audited as `vscode.open`, once per open.
			return { routeId, path: vscodeOpenPath(folder) };
		}),

	/**
	 * A Desktop window that shows the editor renews its lease (every minute while it exists). The same rules as opening
	 * minus the controller device: the window outlives the terminal session it was opened from. `running` false: the page
	 * can stop beating.
	 */
	windowLease: terminalShellProcedure
		.input(VsCodeWindowInput)
		.output(VsCodeWindowLease)
		.mutation(async ({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const owner = windowOwner(ctx, service, input.routeId);
			if (!owner) return { running: false };
			// After a restart of neo the server is found again on the first look.
			await service.status(owner.machine.target).catch(() => undefined);
			return { running: service.lease(owner.machine.ownerId, input.windowId) };
		}),

	/**
	 * A Desktop window is closing. `stop` stops the server too, unless another window still holds a lease on it (any device).
	 * Safe to repeat and for a server or machine that is gone: it answers `stopped`.
	 */
	windowClosed: terminalShellProcedure
		.input(VsCodeWindowCloseInput)
		.output(VsCodeWindowCloseResult)
		.mutation(async ({ ctx, input }) => {
			const service = vscodeOf(ctx);
			const owner = windowOwner(ctx, service, input.routeId);
			if (!owner) return { stopped: true, others: 0 };
			return service.windowClosed(
				owner.ownerId,
				input.windowId,
				{ stop: input.stop },
				{ ...auditActor(ctx), ip: ctx.ip },
			);
		}),

	settings: router({
		get: authedProcedure.output(VsCodeSettings).query(({ ctx }) => {
			featureOn(ctx, "vscode");
			return readVsCodeSettings(ctx.deps.db);
		}),
		set: authedProcedure
			.input(VsCodeSettings.partial())
			.output(VsCodeSettings)
			.mutation(({ ctx, input }) => {
				featureOn(ctx, "vscode");
				const next = writeVsCodeSettings(ctx.deps.db, input, ctx.deps.clock());
				audit(ctx, "vscode.settings", `idle ${next.idleMinutes} min`);
				return next;
			}),
	}),
});
