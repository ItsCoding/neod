import { describe, expect, test } from "vitest";
import { formatRecoveryKey, newRecoveryKey } from "../statelock/recovery.js";
import {
	checkNewPassword,
	NEW_PASSWORD_MAX_BYTES,
	newPasswordProblemText,
} from "./new-password.js";

describe("checkNewPassword", () => {
	test("accepts 12 to 512 characters", () => {
		expect(checkNewPassword("a".repeat(12))).toBeNull();
		expect(checkNewPassword("correct horse battery staple")).toBeNull();
	});
	test("too short and too long", () => {
		expect(checkNewPassword("a".repeat(11))).toBe("too-short");
		expect(checkNewPassword("a".repeat(513))).toBe("too-long");
	});
	test("a newline would cut the line that reaches cryptsetup", () => {
		expect(checkNewPassword("twelve chars\nmore")).toBe("control-characters");
		expect(checkNewPassword("twelve chars\u0000")).toBe("control-characters");
		expect(checkNewPassword("twelve chars\u007f")).toBe("control-characters");
	});
	test("more than 900 JSON bytes is refused, even with fewer than 512 characters", () => {
		// 300 characters of 3 bytes each = 900 bytes; one more character passes the limit
		expect(checkNewPassword("\u20ac".repeat(300))).toBeNull();
		expect(checkNewPassword("\u20ac".repeat(300) + "a")).toBe("too-many-bytes");
		// a quote counts twice in the JSON the page and the socket carry
		expect(checkNewPassword('"'.repeat(451))).toBe("too-many-bytes");
		expect(NEW_PASSWORD_MAX_BYTES).toBe(900);
	});
	test("a decomposed letter is not in normal form C", () => {
		expect(checkNewPassword("cafe\u0301 au lait!!")).toBe("not-nfc");
		expect(checkNewPassword("caf\u00e9 au lait!!")).toBeNull();
	});
	test("the form of a recovery key is refused", () => {
		expect(checkNewPassword(formatRecoveryKey(newRecoveryKey()))).toBe(
			"recovery-key-form",
		);
	});
	test("every problem has a text, and the text never holds a password", () => {
		for (const p of [
			"too-short",
			"too-long",
			"too-many-bytes",
			"control-characters",
			"not-nfc",
			"recovery-key-form",
		] as const)
			expect(newPasswordProblemText(p).length).toBeGreaterThan(10);
	});
});
