import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { unwrapWithRecovery, wrapKeyForRecovery } from "./recovery.js";

describe("wrapKeyForRecovery / unwrapWithRecovery", () => {
	it("round-trips the data key", () => {
		const key = randomBytes(32);
		const { recoveryCode, blob } = wrapKeyForRecovery(key);
		expect(unwrapWithRecovery(blob, recoveryCode)).toEqual(key);
	});

	it("accepts the recovery code typed with other spacing and case", () => {
		const key = randomBytes(32);
		const { recoveryCode, blob } = wrapKeyForRecovery(key);
		expect(
			unwrapWithRecovery(
				blob,
				` ${recoveryCode.replace(/-/g, " ").toUpperCase()} `,
			),
		).toEqual(key);
	});

	it("rejects a wrong recovery code", () => {
		const { blob } = wrapKeyForRecovery(randomBytes(32));
		const { recoveryCode } = wrapKeyForRecovery(randomBytes(32));
		expect(() => unwrapWithRecovery(blob, recoveryCode)).toThrow(
			/recovery code/,
		);
	});

	it("rejects a tampered blob", () => {
		const { recoveryCode, blob } = wrapKeyForRecovery(randomBytes(32));
		const bytes = Buffer.from(blob, "base64url");
		const last = bytes.length - 1;
		bytes.writeUInt8(bytes.readUInt8(last) ^ 0x01, last);
		expect(() =>
			unwrapWithRecovery(bytes.toString("base64url"), recoveryCode),
		).toThrow(/recovery code/);
	});

	it("refuses a key that is not 32 bytes", () => {
		expect(() => wrapKeyForRecovery(randomBytes(16))).toThrow(/32 bytes/);
	});
});
