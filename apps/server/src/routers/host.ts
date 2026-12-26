import { readFileSync } from "node:fs";
import { hostname, release, uptime } from "node:os";
import {
	CLOUD_INIT_TEXT,
	HostName,
	HostRestarting,
	HostTimeView,
	isKnownZone,
	NeoError,
	TimeZoneName,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import { hostZone } from "../backups/time.js";
import type { Context } from "../context.js";
import {
	callHostHelper,
	helperState,
	openedAt,
	refuseWhileBusy,
	timeOf,
} from "../host-settings/index.js";
import { LookStore } from "../look/store.js";
import { pinLocalBoxFolder } from "../storage/layout.js";
import {
	authedProcedure,
	criticalStep,
	requirePanelSession,
	router,
} from "../trpc.js";

function osName(): string {
	try {
		const line = readFileSync("/etc/os-release", "utf8")
			.split("\n")
			.find((l) => l.startsWith("PRETTY_NAME="));
		const name = line?.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "");
		if (name) return name;
	} catch {
		// Not Linux, or not readable.
	}
	return process.platform;
}

const whyOf = (error: unknown) =>
	error instanceof NeoError ? error.message : "failed";

/**
 * Runs one change and writes it to the audit log, with the refusal of the host when it did not happen, and with why neod was
 * not restarted when the change answers that.
 */
async function audited(
	ctx: Context,
	action: string,
	target: string,
	change: () => Promise<string | undefined>,
): Promise<string | undefined> {
	let detail: { failed: string } | { notRestarted: string } | undefined;
	try {
		const notRestarted = await change();
		if (notRestarted !== undefined) detail = { notRestarted };
		return notRestarted;
	} catch (error) {
		detail = { failed: whyOf(error) };
		throw error;
	} finally {
		writeAudit(ctx.deps.db, ctx.deps.clock(), {
			...auditActor(ctx),
			action,
			target,
			ip: ctx.ip,
			...(detail ? { detail } : {}),
		});
	}
}

/** After the restart was asked for, how long new work stays held back should it not come. */
const HOLD_AFTER_MS = 60_000;

/**
 * Makes one change that ends in a restart of neod. From here on nothing new starts that the restart would cut off, and what
 * runs is asked for again right before the restart. Answers why neod was not restarted, when the change was made and the
 * restart was not.
 */
async function thenRestart(
	ctx: Context,
	change: () => Promise<void>,
): Promise<string | undefined> {
	const gate = ctx.services?.restart;
	const release = gate?.hold();
	try {
		refuseWhileBusy(ctx);
		await change();
	} catch (error) {
		release?.();
		throw error;
	}
	try {
		refuseWhileBusy(ctx);
		await callHostHelper(ctx.deps.host.helper, "host.neod.restart", {});
	} catch (error) {
		release?.();
		return whyOf(error);
	}
	gate?.openAfter(HOLD_AFTER_MS);
	return undefined;
}

/** A change after which neod restarts. Refused before the password is asked, so that no confirmation is used up. */
const restarting = authedProcedure
	.use(({ ctx, next }) => {
		requirePanelSession(ctx);
		refuseWhileBusy(ctx);
		return next();
	})
	.use(criticalStep);

export const hostRouter = router({
	/**
	 * Who this server is, the zone its times are shown in, and what is running: the kernel release, the uptime in
	 * seconds and the neo version. Plain facts only; nothing here is a secret.
	 */
	info: authedProcedure.query(({ ctx }) => {
		// what the owner named this server (Settings > Boxes); the network name stays `hostname`
		const { name } = new LookStore(ctx.deps.db).local();
		return {
			// the name neod started with: a new one is taken with the restart
			hostname: ctx.deps.host.time?.running().hostName ?? hostname(),
			...(name ? { name } : {}),
			os: osName(),
			kernel: release(),
			uptimeSeconds: Math.floor(uptime()),
			neoVersion: ctx.deps.config.version,
			timeZone: hostZone(),
		};
	}),

	// Settings > Date, time & name. Reading needs no root; every change goes through one narrow operation of neo-helper.
	time: router({
		get: authedProcedure.output(HostTimeView).query(async ({ ctx }) => {
			const time = timeOf(ctx.deps.host);
			const [status, hostName, renameUnfinished, cloudInit, lan, helper] =
				await Promise.all([
					time.status(),
					time.hostName(),
					time.unfinishedRename(),
					time.cloudInit(),
					ctx.deps.host.addresses.lan().catch(() => null),
					helperState(ctx.deps.host.helper),
				]);
			return {
				now: ctx.deps.clock(),
				zone: status.zone,
				zoneUsable: isKnownZone(status.zone),
				ntp: status.ntp,
				hostName,
				renameUnfinished,
				cloudInit,
				open: openedAt({
					origins: ctx.deps.config.origins,
					hostName,
					runningName: time.running().hostName,
					lan,
					locked: ctx.services?.gateway?.locked() ?? false,
				}),
				running: time.running(),
				helper,
			};
		}),
	}),
	name: router({
		set: restarting
			.input(z.strictObject({ name: HostName }))
			.output(HostRestarting)
			.mutation(async ({ ctx, input }) => {
				const time = timeOf(ctx.deps.host);
				const [current, unfinished, cloudInit] = await Promise.all([
					time.hostName(),
					time.unfinishedRename(),
					time.cloudInit(),
				]);
				if (cloudInit) throw new NeoError("CONFLICT", CLOUD_INIT_TEXT);
				const running = time.running();
				if (
					input.name === current &&
					input.name === running.hostName &&
					unfinished === null
				)
					throw new NeoError("INVALID", "That is already the name");
				// The folder of this server below the NAS share is made from the name neod runs with: it is written down before the
				// name changes, so that the backups stay where they are.
				pinLocalBoxFolder(
					ctx.deps.db,
					() => running.hostName,
					ctx.deps.clock(),
				);
				const notRestarted = await audited(
					ctx,
					"host.name.set",
					`${current} -> ${input.name}`,
					() =>
						thenRestart(ctx, () =>
							callHostHelper(ctx.deps.host.helper, "host.name.set", {
								name: input.name,
							}),
						),
				);
				return { replaces: running.id, notRestarted };
			}),
	}),
	timezones: authedProcedure
		.output(z.array(z.string()))
		.query(({ ctx }) => timeOf(ctx.deps.host).zones()),
	timezone: router({
		set: restarting
			.input(z.strictObject({ zone: TimeZoneName }))
			.output(HostRestarting)
			.mutation(async ({ ctx, input }) => {
				const time = timeOf(ctx.deps.host);
				if (!(await time.zones()).includes(input.zone))
					throw new NeoError(
						"INVALID",
						"That time zone is not in the host's list",
					);
				const { zone } = await time.status();
				const running = time.running();
				if (input.zone === zone && zone === running.zone)
					throw new NeoError("INVALID", "That is already the time zone");
				const notRestarted = await audited(
					ctx,
					"host.timezone.set",
					`${zone} -> ${input.zone}`,
					() =>
						thenRestart(ctx, () =>
							callHostHelper(ctx.deps.host.helper, "host.timezone.set", {
								zone: input.zone,
							}),
						),
				);
				return { replaces: running.id, notRestarted };
			}),
	}),
	ntp: router({
		set: authedProcedure
			.input(z.strictObject({ enabled: z.boolean() }))
			.output(z.object({ ok: z.literal(true) }))
			.mutation(async ({ ctx, input }) => {
				requirePanelSession(ctx);
				await audited(
					ctx,
					"host.ntp.set",
					input.enabled ? "on" : "off",
					async () => {
						await callHostHelper(ctx.deps.host.helper, "host.ntp.set", input);
						return undefined;
					},
				);
				return { ok: true as const };
			}),
	}),
});
