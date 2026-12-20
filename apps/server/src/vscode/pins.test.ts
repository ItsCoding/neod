import { describe, expect, test } from "vitest";
import {
	CODE_SERVER_PINS,
	CODE_SERVER_VERSION,
	PINNED_URL_PREFIX,
	pinFor,
} from "./pins.js";

describe("the pinned code-server release", () => {
	test("has one entry per architecture, each a GitHub release file of the pinned version with a SHA-256", () => {
		expect(Object.keys(CODE_SERVER_PINS).sort()).toEqual(["amd64", "arm64"]);
		for (const [arch, pin] of Object.entries(CODE_SERVER_PINS)) {
			expect(pin.url).toBe(
				`${PINNED_URL_PREFIX}v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-${arch}.tar.gz`,
			);
			expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(pin.size).toBeGreaterThan(100_000_000);
		}
		expect(CODE_SERVER_PINS.amd64.sha256).not.toBe(
			CODE_SERVER_PINS.arm64.sha256,
		);
		expect(CODE_SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
	});
});

describe("pinFor", () => {
	test("maps what uname says to the architecture of the release", () => {
		expect(pinFor("Linux", "x86_64").arch).toBe("amd64");
		expect(pinFor("Linux", "amd64").arch).toBe("amd64");
		expect(pinFor("Linux", "aarch64").arch).toBe("arm64");
		expect(pinFor("Linux", "arm64").arch).toBe("arm64");
		expect(pinFor("Linux", "aarch64").sha256).toBe(
			CODE_SERVER_PINS.arm64.sha256,
		);
	});

	test("refuses a CPU without a release and a system that is not Linux, with a sentence", () => {
		expect(() => pinFor("Linux", "armv7l")).toThrow(
			/no build for this machine's CPU \(armv7l\)/,
		);
		expect(() => pinFor("Linux", "riscv64")).toThrow(/x86_64 and arm64/);
		expect(() => pinFor("Darwin", "arm64")).toThrow(/Linux machines only/);
		expect(() => pinFor("", "")).toThrow();
	});

	test("refuses a pin that is not a release URL of code-server or has no hash (a bad edit of the table)", () => {
		const pins = {
			amd64: {
				url: "http://example.test/x.tar.gz",
				sha256: "a".repeat(64),
				size: 1,
			},
			arm64: {
				url: `${PINNED_URL_PREFIX}v1/x.tar.gz`,
				sha256: "not a hash",
				size: 1,
			},
		};
		expect(() => pinFor("Linux", "x86_64", pins)).toThrow(/not valid/);
		expect(() => pinFor("Linux", "aarch64", pins)).toThrow(/not valid/);
	});
});
