import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import type { AgentHelper } from "./ops.js";
import { startTestBox, type TestBox } from "./test-rig.js";

// The UEFI variables and TPM state of a machine on box 2 do not fit a control line (1 MiB, base64 included), so box 1's helper for a box
// moves them over the agent's stream operations. These tests use real sizes: an aarch64 NVRAM is megabytes.

const MIB = 2 ** 20;
const NAME = "dev-box";
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70";

interface Seen {
	op: string;
	args: Record<string, unknown>;
}

/** A neo-helper of box 2 that holds one machine's firmware state. */
function fakeHelper(state: {
	nvram: Buffer | null;
	tpm: { name: string; data: Buffer }[] | null;
}): { helper: AgentHelper; seen: Seen[] } {
	const seen: Seen[] = [];
	return {
		seen,
		helper: {
			async call(op, args) {
				seen.push({ op, args: args as Record<string, unknown> });
				if (op === "vm.firmware.read")
					return {
						nvram: state.nvram?.toString("base64") ?? null,
						tpm:
							state.tpm?.map((f) => ({
								name: f.name,
								data: f.data.toString("base64"),
							})) ?? null,
						skipped: ["swtpm.sock"],
					};
				if (op === "vm.firmware.write") return { ok: true };
				throw new Error(`unexpected ${op}`);
			},
		},
	};
}

let box: TestBox | null = null;
afterEach(async () => {
	await box?.stop();
	box = null;
});

describe("firmware state over the agent (M1 review: it did not fit a control line)", () => {
	test("a 3 MiB NVRAM and TPM files are read, byte for byte", async () => {
		const nvram = randomBytes(3 * MIB);
		const tpm = [
			{ name: "tpm2-00.permall", data: randomBytes(70_000) },
			{ name: "tpm2-00.volatilestate", data: randomBytes(5) },
		];
		const { helper, seen } = fakeHelper({ nvram, tpm });
		box = await startTestBox({ helper });
		const got = await box.helper.call("vm.firmware.read", {
			name: NAME,
			uuid: UUID,
		});
		expect(Buffer.from(got.nvram as string, "base64").equals(nvram)).toBe(true);
		expect(got.tpm?.map((f) => f.name)).toEqual(tpm.map((f) => f.name));
		for (const [i, f] of (got.tpm ?? []).entries())
			expect(Buffer.from(f.data, "base64").equals(tpm[i]?.data as Buffer)).toBe(
				true,
			);
		expect(got.skipped).toEqual(["swtpm.sock"]);
		expect(seen.map((s) => s.op)).toEqual(["vm.firmware.read"]);
	});

	test("a machine with no firmware state reads as nothing", async () => {
		const { helper } = fakeHelper({ nvram: null, tpm: null });
		box = await startTestBox({ helper });
		expect(
			await box.helper.call("vm.firmware.read", { name: NAME, uuid: UUID }),
		).toEqual({ nvram: null, tpm: null, skipped: ["swtpm.sock"] });
	});

	test("the stage step carries 3 MiB to the box's helper; commit and revert are plain helper calls", async () => {
		const nvram = randomBytes(3 * MIB);
		const tpm = [{ name: "tpm2-00.permall", data: randomBytes(1000) }];
		const { helper, seen } = fakeHelper({ nvram: null, tpm: null });
		box = await startTestBox({ helper });
		await box.helper.call("vm.firmware.write", {
			name: NAME,
			uuid: UUID,
			step: "stage",
			nvram: nvram.toString("base64"),
			tpm: tpm.map((f) => ({ name: f.name, data: f.data.toString("base64") })),
		});
		await box.helper.call("vm.firmware.write", {
			name: NAME,
			uuid: UUID,
			step: "commit",
		});
		expect(seen.map((s) => [s.op, s.args.step])).toEqual([
			["vm.firmware.write", "stage"],
			["vm.firmware.write", "commit"],
		]);
		const staged = seen[0]?.args as {
			nvram: string;
			tpm: { name: string; data: string }[];
		};
		expect(Buffer.from(staged.nvram, "base64").equals(nvram)).toBe(true);
		expect(staged.tpm[0]?.name).toBe("tpm2-00.permall");
		expect(
			Buffer.from(staged.tpm[0]?.data as string, "base64").equals(
				tpm[0]?.data as Buffer,
			),
		).toBe(true);
	});

	test("state larger than the limit is refused on both sides, and the helper is never asked", async () => {
		const { helper, seen } = fakeHelper({ nvram: null, tpm: null });
		box = await startTestBox({ helper });
		const big = Buffer.alloc(8 * MIB + 1).toString("base64");
		await expect(
			box.helper.call("vm.firmware.write", {
				name: NAME,
				uuid: UUID,
				step: "stage",
				nvram: big,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		// box 1 is not trusted by the agent: the agent's own schema refuses a size beyond the limit
		await expect(
			box.connection.stream("vm.firmware.put", {
				name: NAME,
				uuid: UUID,
				nvram: 8 * MIB + 1,
				tpm: null,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(seen).toEqual([]);
	});

	test("a box without a helper says so; an operation outside the allow-list stays refused", async () => {
		box = await startTestBox({});
		await expect(
			box.helper.call("vm.firmware.read", { name: NAME, uuid: UUID }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			box.helper.call("apt.check", {} as never),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("a name that is not a machine name never reaches the agent", async () => {
		const { helper, seen } = fakeHelper({ nvram: null, tpm: null });
		box = await startTestBox({ helper });
		await expect(
			box.helper.call("vm.firmware.read", {
				name: "../../etc",
				uuid: UUID,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(seen).toEqual([]);
	});
});
