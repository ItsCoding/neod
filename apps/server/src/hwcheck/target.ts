import type { BoxConnection } from "@neo/host/box";
import {
	HELPER_OPS,
	type HelperArgs,
	type HelperOp,
	type HelperResult,
	type HwcheckStartArgs,
	type HwcheckStatusResult,
	NeoError,
	type SmartReadResult,
} from "@neo/shared";

// Where a check runs: this box (through the helper) or another box (through the agent connection, which passes the same four helper
// operations on to the box's own helper; the agent has them in its allow-list). The service only sees this small interface.

export interface HwTarget {
	start(args: HwcheckStartArgs, signal?: AbortSignal): Promise<void>;
	status(signal?: AbortSignal): Promise<HwcheckStatusResult>;
	cancel(signal?: AbortSignal): Promise<void>;
	smart(signal?: AbortSignal): Promise<SmartReadResult>;
}

/** What the target needs of this box's helper client. */
export interface LocalHelper {
	call<O extends HelperOp>(
		op: O,
		args: HelperArgs<O>,
		opts?: { signal?: AbortSignal },
	): Promise<HelperResult<O>>;
}

export function localTarget(helper: LocalHelper): HwTarget {
	return {
		async start(args, signal) {
			await helper.call("hwcheck.start", args, { signal });
		},
		status: (signal) => helper.call("hwcheck.status", {}, { signal }),
		async cancel(signal) {
			await helper.call("hwcheck.cancel", {}, { signal });
		},
		smart: (signal) => helper.call("smart.read", {}, { signal }),
	};
}

/** The parts of a box connection this file uses (tests give a smaller one). */
export type BoxCall = Pick<BoxConnection, "call">;

export function remoteTarget(conn: BoxCall): HwTarget {
	const call = async <
		O extends
			| "hwcheck.start"
			| "hwcheck.status"
			| "hwcheck.cancel"
			| "smart.read",
	>(
		op: O,
		args: HelperArgs<O>,
		signal?: AbortSignal,
	): Promise<HelperResult<O>> => {
		const answer = await conn.call(
			"helper.call",
			{ op, args },
			{
				signal:
					signal ?? AbortSignal.timeout(HELPER_OPS[op].timeoutMs ?? 30_000),
			},
		);
		// what comes back from the box is checked like anything else that comes from it
		const parsed = HELPER_OPS[op].result.safeParse(answer);
		if (!parsed.success)
			throw new NeoError(
				"UNAVAILABLE",
				"The box gave an answer neod cannot read",
			);
		return parsed.data as HelperResult<O>;
	};
	return {
		async start(args, signal) {
			await call("hwcheck.start", args, signal);
		},
		status: (signal) => call("hwcheck.status", {}, signal),
		async cancel(signal) {
			await call("hwcheck.cancel", {}, signal);
		},
		smart: (signal) => call("smart.read", {}, signal),
	};
}
