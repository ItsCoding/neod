import { NeoError } from "@neo/shared";
import { didNotFinish } from "./child.js";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";
import { createOpGate, type OpGate } from "./op-gate.js";
import type { Handlers, OpsModule } from "./ops.js";
import { createRunGuard, type RunGuard } from "./run-guard.js";

// `system.reboot` and `system.poweroff`: the restart and the switch-off of this host, on the panel's server and on a second box.
// They take no argument. Whether it may happen now is decided here, by the helper's own look at the units of root and at what it is
// doing itself, whatever the caller looked at before. Who may ask (password, typed name) is the server's matter.

const ORDER = "systemctl";

export interface HostPowerDeps {
	/** Default: the real programs. A test always brings its own. */
	run?: RunChild;
	systemctl?: string;
	guard?: RunGuard;
	gate?: OpGate;
	/** After one was asked for, no other for this long, and nothing that must finish begins (default one minute). */
	minGapMs?: number;
}

export function createHostPowerModule(deps: HostPowerDeps = {}): OpsModule & {
	ops: Pick<Handlers, "system.reboot" | "system.poweroff">;
} {
	const run = deps.run ?? runChild;
	const systemctl = deps.systemctl ?? FIXED.systemctl;
	const guard = deps.guard ?? createRunGuard({ run, systemctl });
	const gate = deps.gate ?? createOpGate();
	const gap = deps.minGapMs ?? LIMITS.hostPowerMinGapMs;

	/** Too slow is not refused: whoever asked must not take it for a "no". */
	const order: RunChild = (call) =>
		run(call).catch((error) => {
			throw error instanceof NeoError && error.message === didNotFinish(ORDER)
				? new NeoError("UNAVAILABLE", "systemd did not answer in time")
				: error;
		});

	const ask = (verb: "reboot" | "poweroff") =>
		gate.alone(
			verb === "reboot"
				? "This server is about to restart"
				: "This server is about to switch off",
			async (coming) => {
				await guard.refuse("all");
				// from here on it may happen, also when no answer comes back
				coming(gap);
				const out = await order({
					file: systemctl,
					args: ["--no-pager", "--no-ask-password", "--no-block", verb],
					timeoutMs: LIMITS.hostPowerTimeoutMs,
					maxOutputBytes: 64 * 1024,
					label: ORDER,
				});
				if (out.code !== 0) {
					coming(0);
					throw new NeoError(
						"UNAVAILABLE",
						verb === "reboot"
							? "systemd did not accept the reboot"
							: "systemd did not accept the switch-off",
					);
				}
				return { ok: true as const };
			},
			{ overStuck: true },
		);

	return {
		unitNames: [],
		ops: {
			"system.reboot": () => ask("reboot"),
			"system.poweroff": () => ask("poweroff"),
		},
	};
}
