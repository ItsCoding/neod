import { ROOT_RUN_RULES } from "@neo/shared";
import type { ChildCall, RunChild } from "./limits.js";

/** What the look of the run guard gets where nothing runs. A block that follows for the same unit counts instead. */
export const NOTHING_RUNS = ROOT_RUN_RULES.filter(
	(rule) => !rule.unit.endsWith("*"),
)
	.map(
		(rule) =>
			`Id=${rule.unit}\nLoadState=loaded\nActiveState=inactive\nSubState=dead\n`,
	)
	.join("\n");

/** One unit of the stand-in; what is not said is that of a unit that is installed, enabled and at rest. */
export interface StandInUnit {
	load?: string;
	active?: string;
	sub?: string;
	enabled?: string;
	/** When it was started, epoch ms. */
	since?: number;
}

/**
 * A stand-in for `systemctl` and `systemd-run` in the tests of the helper: nothing of the computer that runs them is asked,
 * started or stopped. `show` answers as systemd 257 does: a block for every name, also for a unit that does not exist, and for a
 * pattern only the units it finds.
 */
export function systemdStandIn(units: Record<string, StandInUnit> = {}) {
	const calls: ChildCall[] = [];
	const state = {
		units,
		calls,
		/** `show` fails, or prints this instead. */
		show: null as null | { code: number; stdout: string },
		/** The exit code of everything that is not `show`; an error is thrown in its place. */
		answer: 0 as number | Error,
		/** Called before each `show` is answered. */
		onShow: (): void => {},
		/** The programs that were run with their arguments, without the looks. */
		acts: (): string[][] =>
			calls
				.filter((call) => !call.args.includes("show"))
				.map((call) => [call.file, ...call.args]),
	};
	const block = (unit: string, props: readonly string[]): string => {
		const known = state.units[unit];
		const values: Record<string, string> = {
			Id: unit,
			LoadState: known?.load ?? (known ? "loaded" : "not-found"),
			ActiveState: known?.active ?? "inactive",
			SubState: known?.sub ?? (known?.active === "active" ? "running" : "dead"),
			UnitFileState: known?.enabled ?? (known ? "enabled" : ""),
			ActiveEnterTimestamp: known?.since
				? `@${Math.floor(known.since / 1000)}`
				: "",
		};
		return props.map((p) => `${p}=${values[p] ?? ""}`).join("\n");
	};
	const run: RunChild = async (call) => {
		calls.push(call);
		if (!call.args.includes("show")) {
			if (state.answer instanceof Error) throw state.answer;
			return { code: state.answer, stdout: "" };
		}
		state.onShow();
		if (state.show) return state.show;
		const props = call.args.filter((_, i) => call.args[i - 1] === "-p");
		const names = call.args.slice(call.args.indexOf("--") + 1);
		return {
			code: 0,
			stdout: names
				.flatMap((name) =>
					name.endsWith("*")
						? Object.keys(state.units).filter((u) =>
								u.startsWith(name.slice(0, -1)),
							)
						: [name],
				)
				.map((unit) => block(unit, props))
				.join("\n\n"),
		};
	};
	return Object.assign(state, { run });
}
