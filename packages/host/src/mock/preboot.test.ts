import {
	EncryptionStatus,
	PrebootAttemptsResult,
	PrebootRefreshResult,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createMockHelper } from "./helper.js";
import {
	createMockPreboot,
	MOCK_ENCRYPTION_MODES,
	mockEncryptionMode,
} from "./preboot.js";

const T0 = 1_766_300_000_000;

describe("the mock host's preboot encryption", () => {
	test("the mode comes from the flag, and anything unknown is none", () => {
		expect(mockEncryptionMode(undefined)).toBe("none");
		expect(mockEncryptionMode("")).toBe("none");
		expect(mockEncryptionMode("sideways")).toBe("none");
		for (const m of MOCK_ENCRYPTION_MODES)
			expect(mockEncryptionMode(m)).toBe(m);
	});

	test("every mode answers a status that passes the schema, and none is not configured", () => {
		for (const m of MOCK_ENCRYPTION_MODES) {
			const s = EncryptionStatus.parse(createMockPreboot(m, () => T0).status());
			expect(s.configured, m).toBe(m !== "none");
		}
	});

	test("the modes differ the way the card needs", () => {
		const get = (m: Parameters<typeof createMockPreboot>[0]) =>
			createMockPreboot(m, () => T0).status();
		expect(get("fresh").layout).toBe("fresh");
		expect(get("fresh").reencrypt).toBeNull();
		expect(get("inplace-running").reencrypt?.state).toBe("running");
		expect(get("inplace-done").reencrypt?.state).toBe("done");
		expect(get("check-failed").initramfs.some((c) => !c.ok)).toBe(true);
		expect(get("fresh").initramfs.every((c) => c.ok)).toBe(true);
		expect(get("key-unseen").recoveryKeyUnseen).toBe(true);
		expect(get("fresh").recoveryKeyUnseen).toBe(false);
	});

	test("a refresh repairs the failing check, and a host without encryption refuses", () => {
		const m = createMockPreboot("check-failed", () => T0);
		expect(m.status().initramfs.some((c) => !c.ok)).toBe(true);
		expect(PrebootRefreshResult.parse(m.refresh()).ok).toBe(true);
		expect(m.status().initramfs.every((c) => c.ok)).toBe(true);
		expect(m.refreshCalls()).toBe(1);
		expect(() => createMockPreboot("none", () => T0).refresh()).toThrow();
	});

	test("the attempts are JSON lines of the log's format, none on a plain host", () => {
		expect(createMockPreboot("none", () => T0).attempts()).toEqual({
			text: null,
		});
		const a = PrebootAttemptsResult.parse(
			createMockPreboot("fresh", () => T0).attempts(),
		);
		const rows = (a.text ?? "").split("\n").map((l) => JSON.parse(l));
		expect(rows.map((r) => r.result)).toEqual(["wrong", "wrong", "opened"]);
	});

	test("the helper answers the three operations by mode", async () => {
		const helper = createMockHelper({ encryption: "check-failed" });
		const before = EncryptionStatus.parse(
			await helper.call("preboot.status", {}),
		);
		expect(before.initramfs.some((c) => !c.ok)).toBe(true);
		await helper.call("preboot.refresh", {});
		const after = EncryptionStatus.parse(
			await helper.call("preboot.status", {}),
		);
		expect(after.initramfs.every((c) => c.ok)).toBe(true);
		expect((await helper.call("preboot.attempts", {})).text).toContain(
			"opened",
		);
		await expect(
			helper.call("preboot.status", { x: 1 } as never),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		const plain = createMockHelper({ encryption: "none" });
		expect((await plain.call("preboot.status", {})).configured).toBe(false);
	});
});
