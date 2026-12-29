import {
	type HelperServiceId,
	NeoError,
	parseUnitBlocks,
	restartUnitsOf,
	SERVICE_RESTART_DELAY_S,
} from "@neo/shared";
import { didNotFinish } from "./child.js";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";
import { createOpGate, type OpGate } from "./op-gate.js";
import type { Handlers, OpsModule } from "./ops.js";
import { roleOf } from "./role.js";
import { createRunGuard, type RunGuard } from "./run-guard.js";

// `service.restart`: restarts one of neod's own services. The caller sends the id of a row of `OPS_SERVICES`; which units that is,
// and whether this host has such a row at all, is looked up here. The verb and every argument are fixed. The restart comes two
// seconds later, from a timer of systemd: the answer gets out before the connection it goes through is cut, and the helper can
// restart itself.

const UNIT = "neo-ops-restart";
const MOMENT_AGO = "This service was started a moment ago";

export interface ServiceRestartDeps {
	run?: RunChild;
	systemctl?: string;
	systemdRun?: string;
	/** `/etc/neo/neo.env`; tests name another file. */
	envFile?: string;
	guard?: RunGuard;
	gate?: OpGate;
	now?: () => number;
	/** The same service again only after this long (default 30 s). */
	minGapMs?: number;
}

export function createServiceRestartModule(
	deps: ServiceRestartDeps = {},
): OpsModule & { ops: Pick<Handlers, "service.restart"> } {
	const run = deps.run ?? runChild;
	const systemctl = deps.systemctl ?? FIXED.systemctl;
	const guard = deps.guard ?? createRunGuard({ run, systemctl });
	const gate = deps.gate ?? createOpGate();
	const now = deps.now ?? Date.now;
	const gap = deps.minGapMs ?? LIMITS.serviceRestartMinGapMs;
	const last = new Map<HelperServiceId, number>();

	/** The units of the service that are here and in use. A unit the owner or neod has switched off is not started by a restart. */
	async function inUse(
		service: HelperServiceId,
		units: readonly string[],
	): Promise<string[]> {
		const out = await run({
			file: systemctl,
			args: [
				"--no-pager",
				"--no-ask-password",
				"--timestamp=unix",
				"show",
				...[
					"Id",
					"LoadState",
					"ActiveState",
					"UnitFileState",
					"ActiveEnterTimestamp",
				].flatMap((p) => ["-p", p]),
				"--",
				...units,
			],
			timeoutMs: LIMITS.serviceShowTimeoutMs,
			maxOutputBytes: 64 * 1024,
			label: "systemctl",
		});
		const blocks = parseUnitBlocks(out.stdout);
		if (out.code !== 0 || units.some((u) => !blocks.get(u)?.ActiveState))
			throw new NeoError(
				"UNAVAILABLE",
				"systemd did not answer; try again in a moment",
			);
		const loaded = units.filter((u) => blocks.get(u)?.LoadState === "loaded");
		if (loaded.length === 0)
			throw new NeoError("NOT_FOUND", "This service is not on this host");
		const used = loaded.filter(
			(u) =>
				blocks.get(u)?.ActiveState !== "inactive" ||
				blocks.get(u)?.UnitFileState === "enabled",
		);
		if (used.length === 0)
			throw new NeoError("CONFLICT", "This service is switched off");
		// Asked of systemd as well: what this process remembers is gone when it was restarted in between. Not for the helper itself,
		// which a request like this one may just have started.
		const started = (u: string) =>
			Number(/^@(\d+)/.exec(blocks.get(u)?.ActiveEnterTimestamp ?? "")?.[1]) *
			1000;
		if (service !== "helper" && used.some((u) => now() - started(u) < gap))
			throw new NeoError("UNAVAILABLE", MOMENT_AGO);
		return used;
	}

	async function restart(
		service: HelperServiceId,
		coming: (ms: number) => void,
	): Promise<{ ok: true; at: number }> {
		const units = restartUnitsOf(
			service,
			await roleOf(deps.envFile ?? FIXED.neoEnv),
		);
		if (!units)
			throw new NeoError("FORBIDDEN", "This host has no such service");
		// the helper is what works on a drive; the other services do not matter to that
		await guard.refuse(service === "helper" ? "all" : "host");
		const before = last.get(service);
		if (before !== undefined && now() - before < gap)
			throw new NeoError("UNAVAILABLE", MOMENT_AGO);
		const used = await inUse(service, units);
		const at = now();
		last.set(service, at);
		coming(SERVICE_RESTART_DELAY_S * 1000 + 1000);
		let code: number | null;
		try {
			({ code } = await run({
				file: deps.systemdRun ?? FIXED.systemdRun,
				args: [
					"--no-ask-password",
					"--quiet",
					"--collect",
					// one name for all of them: systemd itself takes no second one while the first waits
					`--unit=${UNIT}`,
					`--on-active=${SERVICE_RESTART_DELAY_S}s`,
					"--timer-property=AccuracySec=100ms",
					"--",
					systemctl,
					"--no-ask-password",
					"restart",
					"--",
					...used,
				],
				timeoutMs: LIMITS.serviceShowTimeoutMs,
				maxOutputBytes: 4096,
				label: "systemd-run",
			}));
		} catch (error) {
			// stopped at its limit: systemd may have the request, and an error must mean that no restart follows
			if (
				error instanceof NeoError &&
				error.message === didNotFinish("systemd-run")
			)
				return { ok: true as const, at };
			last.delete(service);
			coming(0);
			throw error;
		}
		if (code !== 0) {
			last.delete(service);
			coming(0);
			throw new NeoError("UNAVAILABLE", "systemd did not take the restart");
		}
		return { ok: true as const, at };
	}

	return {
		unitNames: [],
		ops: {
			// a restart of the helper cuts what the helper is doing, the others do not
			"service.restart": async ({ service }) => {
				if (service === "helper")
					return gate.alone(
						"The root helper is about to restart",
						(coming) => restart(service, coming),
						{ overStuck: true },
					);
				gate.refuseWhileHeld();
				return restart(service, () => {});
			},
		},
	};
}
