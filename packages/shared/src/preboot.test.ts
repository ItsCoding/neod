import { describe, expect, test } from "vitest";
import {
	EncryptionStatus,
	InitramfsCheck,
	PrebootAttemptsArgs,
	PrebootAttemptsResult,
	PrebootConfig,
	PrebootRefreshArgs,
	PrebootRefreshResult,
	PrebootStatusArgs,
	pinnedImageOk,
	ReencryptProgress,
	UNLOCK_BUILD,
	unlockBuildFailure,
} from "./preboot.js";

// The line install/preboot/lib.sh's pb_conf_write printed in tests/unit-scripts/preboot-lib.test.ts (pasted in).
const BASH_LINE =
	'{ "version": 1, "partUuid": "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", "mapper": "neo-root", "layout": "inplace", "sshPort": 2222, "tailscale": "off", "createdAt": 1766300000000 }';

describe("PrebootConfig", () => {
	test("accepts what bash writes", () => {
		expect(PrebootConfig.parse(JSON.parse(BASH_LINE))).toMatchObject({
			layout: "inplace",
			tailscale: "off",
			sshPort: 2222,
		});
	});
	test("refuses extra keys, a wrong version, a bad uuid, a wrong mapper", () => {
		const base = JSON.parse(BASH_LINE) as Record<string, unknown>;
		expect(PrebootConfig.safeParse({ ...base, extra: 1 }).success).toBe(false);
		expect(PrebootConfig.safeParse({ ...base, version: 2 }).success).toBe(
			false,
		);
		expect(PrebootConfig.safeParse({ ...base, partUuid: "../x" }).success).toBe(
			false,
		);
		expect(PrebootConfig.safeParse({ ...base, mapper: "other" }).success).toBe(
			false,
		);
		expect(PrebootConfig.safeParse({ ...base, layout: "x" }).success).toBe(
			false,
		);
		expect(PrebootConfig.safeParse({ ...base, tailscale: "x" }).success).toBe(
			false,
		);
	});
});

describe("ReencryptProgress / InitramfsCheck", () => {
	test("progress", () => {
		const ok = {
			state: "running",
			bytesDone: 10,
			bytesTotal: 100,
			rateBps: 5,
			etaSeconds: null,
			at: 1,
		};
		expect(ReencryptProgress.parse(ok)).toEqual(ok);
		expect(ReencryptProgress.safeParse({ ...ok, state: "x" }).success).toBe(
			false,
		);
	});
	test("check: at most 20 missing items of at most 120 characters", () => {
		const base = { kernel: "6.12.0", ok: false, builtAt: 1 };
		expect(
			InitramfsCheck.safeParse({ ...base, missing: Array(20).fill("a") })
				.success,
		).toBe(true);
		expect(
			InitramfsCheck.safeParse({ ...base, missing: Array(21).fill("a") })
				.success,
		).toBe(false);
		expect(
			InitramfsCheck.safeParse({ ...base, missing: ["a".repeat(121)] }).success,
		).toBe(false);
	});
});

/** Every key name of a zod schema, walked through objects, arrays, unions, optionals and nullables. */
function keysOf(schema: unknown, out = new Set<string>()): Set<string> {
	const s = schema as {
		def?: { type?: string; shape?: Record<string, unknown> } & Record<
			string,
			unknown
		>;
		shape?: Record<string, unknown>;
	};
	const shape = s.shape ?? s.def?.shape;
	if (shape) {
		for (const [k, v] of Object.entries(shape)) {
			out.add(k);
			keysOf(v, out);
		}
	}
	const inner = [
		s.def?.innerType,
		s.def?.element,
		...((s.def?.options as unknown[] | undefined) ?? []),
	];
	for (const i of inner) if (i) keysOf(i, out);
	return out;
}

describe("EncryptionStatus", () => {
	const ALLOWED = new Set([
		"keySize",
		"keyslots",
		"recoveryKeyPresent",
		"recoveryKeyUnseen",
	]);
	test("no key name hints at a secret, except the four named", () => {
		const names = [...keysOf(EncryptionStatus)];
		expect(names.length).toBeGreaterThan(15);
		const bad = names.filter(
			(n) => /key|secret|pass/i.test(n) && !ALLOWED.has(n),
		);
		expect(bad).toEqual([]);
		for (const n of ALLOWED) expect(names).toContain(n);
	});
	test("accepts an unconfigured and a configured status", () => {
		const off = {
			configured: false,
			broken: null,
			layout: null,
			device: null,
			reencrypt: null,
			initramfs: [],
			pinnedKernel: null,
			recoveryKeyPresent: false,
			recoveryKeyUnseen: false,
			reencryptOnline: false,
			inplaceStep: null,
			inplaceReason: null,
			grubSavedEntry: null,
			sshLogins: 0,
			sshPort: 2222,
			tailscale: "off",
		};
		expect(EncryptionStatus.parse(off)).toEqual(off);
		const on = {
			...off,
			configured: true,
			layout: "fresh",
			tailscale: "host",
			device: {
				partUuid: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
				cipher: "aes-xts-plain64",
				keySize: 512,
				pbkdf: "argon2id",
				sectorSize: 512,
				keyslots: [0, 1],
			},
			initramfs: [{ kernel: "6.12.0", ok: true, missing: [], builtAt: 1 }],
			pinnedKernel: "6.12.0",
			recoveryKeyPresent: true,
			grubSavedEntry: "gnulinux-advanced-0f1e>gnulinux-6.12.0-advanced-0f1e",
			sshLogins: 2,
		};
		expect(EncryptionStatus.parse(on)).toEqual(on);
	});
});

describe("pinnedImageOk", () => {
	const checks = [
		{ kernel: "6.12.1", ok: true },
		{ kernel: "6.12.2", ok: false },
	];
	test("only a pinned kernel with an ok verdict counts; nothing is assumed good", () => {
		expect(pinnedImageOk("6.12.1", checks)).toBe(true);
		expect(pinnedImageOk("6.12.2", checks)).toBe(false);
		expect(pinnedImageOk("6.12.3", checks)).toBe(false);
		expect(pinnedImageOk(null, checks)).toBe(false);
		expect(pinnedImageOk("", checks)).toBe(false);
		expect(pinnedImageOk("6.12.1", [])).toBe(false);
	});
});

describe("the preboot helper operations", () => {
	test("take no argument and refuse extra ones", () => {
		for (const schema of [
			PrebootStatusArgs,
			PrebootAttemptsArgs,
			PrebootRefreshArgs,
		])
			expect(schema.safeParse({ path: "/etc/shadow" }).success).toBe(false);
		expect(PrebootRefreshArgs.parse({})).toEqual({});
	});
	test("the answers are bounded", () => {
		expect(
			PrebootRefreshResult.safeParse({ ok: true, lines: Array(51).fill("x") })
				.success,
		).toBe(false);
		expect(
			PrebootRefreshResult.safeParse({ ok: true, lines: ["x".repeat(301)] })
				.success,
		).toBe(false);
		expect(PrebootAttemptsResult.parse({ text: null })).toEqual({ text: null });
	});
});

describe("unlockBuildFailure", () => {
	const failed = {
		kernel: UNLOCK_BUILD,
		ok: false,
		missing: ["an authorized ssh key", "the TLS key"],
	};
	test("the reason of the failed build, whatever the kernels' images say; null without one", () => {
		expect(
			unlockBuildFailure([{ kernel: "6.12.1", ok: true, missing: [] }, failed]),
		).toBe("an authorized ssh key; the TLS key");
		expect(unlockBuildFailure([{ ...failed, missing: [] }])).toBe(
			"the reason is not recorded",
		);
		expect(
			unlockBuildFailure([{ kernel: "6.12.1", ok: false, missing: ["x"] }]),
		).toBeNull();
		// the entry is not a kernel: it never makes the pinned image count
		expect(pinnedImageOk(UNLOCK_BUILD, [failed])).toBe(false);
	});
});
