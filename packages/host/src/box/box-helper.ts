import {
	AGENT_HELPER_OPS,
	HELPER_OPS,
	type HelperArgs,
	type HelperOp,
	type HelperResult,
	NeoError,
} from "@neo/shared";
import type { HelperCallOptions, HelperClient } from "../ports.js";
import type { BoxConnection } from "./connection.js";

// The neo-helper of a box, as a HelperClient on box 1: the operations of `AGENT_HELPER_OPS` go through the agent (`helper.call`), nothing
// else does. Job code that works on a machine of that box (UEFI variables, TPM state, the QEMU log) takes its helper from here.

export function createBoxHelper(
	connection: Pick<BoxConnection, "call" | "state">,
): HelperClient {
	return {
		async available() {
			return connection.state.link === "online";
		},
		async call<O extends HelperOp>(
			op: O,
			args: HelperArgs<O>,
			opts?: HelperCallOptions<O>,
		): Promise<HelperResult<O>> {
			if (!AGENT_HELPER_OPS.includes(op))
				throw new NeoError(
					"FORBIDDEN",
					"This helper operation is not available on another box",
				);
			const def = HELPER_OPS[op];
			const parsed = def.args.safeParse(args);
			if (!parsed.success)
				throw new NeoError("INVALID", `Invalid arguments for ${op}`);
			const answer = await connection.call(
				"helper.call",
				{ op, args: parsed.data },
				{
					signal: opts?.signal,
					onProgress: opts?.onProgress as ((p: unknown) => void) | undefined,
				},
			);
			const result = def.result.safeParse(answer);
			if (!result.success)
				throw new NeoError(
					"INTERNAL",
					"The box answered a helper operation in a way neod does not understand",
				);
			return result.data as HelperResult<O>;
		},
	};
}
