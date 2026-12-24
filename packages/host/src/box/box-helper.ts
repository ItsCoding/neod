import { Readable } from "node:stream";
import {
	AGENT_HELPER_OPS,
	FIRMWARE_MAX_BYTES,
	type FirmwareReadResult,
	FirmwareWriteArgs,
	HELPER_OPS,
	type HelperArgs,
	type HelperOp,
	type HelperResult,
	NeoError,
} from "@neo/shared";
import type { HelperCallOptions, HelperClient } from "../ports.js";
import type { BoxConnection } from "./connection.js";
import { exactly, sendBytes } from "./stream-io.js";

// The neo-helper of a box, as a HelperClient on box 1: the operations of `AGENT_HELPER_OPS` go through the agent (`helper.call`), nothing
// else does. Job code that works on a machine of that box (UEFI variables, TPM state, the QEMU log) takes its helper from here.
//
// The UEFI variables and TPM state do not fit a control line (1 MiB, and an aarch64 NVRAM alone is more once it is base64), so the
// two operations that carry them, `vm.firmware.read` and `vm.firmware.write` with step `stage`, go over the agent's stream operations
// `vm.firmware.get` and `vm.firmware.put`: the line carries the sizes, the bytes follow. The caller sees the helper's own shapes.

type BoxHelperConnection = Pick<
	BoxConnection,
	"call" | "state" | "stream" | "streamWithResult"
>;

async function readExactly(
	stream: Readable,
	bytes: number,
	what: string,
): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const chunk of exactly(stream, bytes, what))
		parts.push(chunk as Buffer);
	return Buffer.concat(parts);
}

export function createBoxHelper(connection: BoxHelperConnection): HelperClient {
	/** `vm.firmware.read`: the sizes come first, then the bytes of the NVRAM and of each TPM file. */
	async function readFirmware(
		args: HelperArgs<"vm.firmware.read">,
		signal: AbortSignal | undefined,
	): Promise<FirmwareReadResult> {
		const { stream, result } = await connection.streamWithResult(
			"vm.firmware.get",
			args,
			{ signal },
		);
		try {
			const total =
				(result.nvram ?? 0) +
				(result.tpm ?? []).reduce((sum, f) => sum + f.bytes, 0);
			if (total > FIRMWARE_MAX_BYTES)
				throw new NeoError(
					"INTERNAL",
					"The box sent more firmware state than allowed",
				);
			const all = await readExactly(stream, total, "the firmware state");
			let at = 0;
			const next = (n: number): string => {
				const part = all.subarray(at, at + n).toString("base64");
				at += n;
				return part;
			};
			return {
				nvram: result.nvram === null ? null : next(result.nvram),
				tpm: result.tpm
					? result.tpm.map((f) => ({ name: f.name, data: next(f.bytes) }))
					: null,
				skipped: result.skipped,
			};
		} finally {
			stream.destroy();
		}
	}

	/** `vm.firmware.write` with step `stage`: the sizes go in the arguments, the bytes after them. */
	async function stageFirmware(
		args: HelperArgs<"vm.firmware.write">,
		signal: AbortSignal | undefined,
	): Promise<{ kept?: string }> {
		const nvram =
			args.nvram === undefined ? null : Buffer.from(args.nvram, "base64");
		const tpm = args.tpm?.map((f) => ({
			name: f.name,
			data: Buffer.from(f.data, "base64"),
		}));
		const parts = [
			...(nvram ? [nvram] : []),
			...(tpm ?? []).map((f) => f.data),
		];
		const total = parts.reduce((sum, p) => sum + p.length, 0);
		if (total > FIRMWARE_MAX_BYTES)
			throw new NeoError(
				"INVALID",
				"The firmware state is larger than allowed",
			);
		const stream = await connection.stream(
			"vm.firmware.put",
			{
				name: args.name,
				uuid: args.uuid,
				nvram: nvram ? nvram.length : null,
				tpm: tpm
					? tpm.map((f) => ({ name: f.name, bytes: f.data.length }))
					: null,
			},
			{ signal },
		);
		try {
			return await sendBytes(stream, Readable.from(parts), total, signal);
		} finally {
			stream.destroy();
		}
	}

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
			if (op === "vm.firmware.read")
				return (await readFirmware(
					parsed.data as HelperArgs<"vm.firmware.read">,
					opts?.signal,
				)) as HelperResult<O>;
			if (op === "vm.firmware.write") {
				const write = FirmwareWriteArgs.parse(parsed.data);
				if (write.step === "stage") {
					const done = await stageFirmware(write, opts?.signal);
					return { ok: true, ...done } as HelperResult<O>;
				}
			}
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
