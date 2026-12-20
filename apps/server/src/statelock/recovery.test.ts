import { describe, expect, test } from "vitest";
import {
	formatRecoveryKey,
	type KitMaterial,
	newRecoveryKey,
	parseRecoveryKey,
	recoveryPassphrase,
	renderKitHtml,
	renderKitText,
} from "./recovery.js";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1));
const MATERIAL: KitMaterial = {
	recoveryKey: formatRecoveryKey(KEY),
	resticPassword: "R3st1c-passw0rd_abcdefghijklmnopqrstuvwxyz0123",
	neoRecoveryCode:
		"0123abcd-4567ef01-89abcdef-01234567-89abcdef-01234567-89abcdef-01234567",
	partUuid: "11111111-2222-4333-8444-555555555555",
	madeAt: Date.UTC(2026, 10, 27, 9, 30),
};

describe("the recovery key", () => {
	test("is 8 groups of 7 base32 characters, and parses back to the same 32 bytes", () => {
		const shown = formatRecoveryKey(KEY);
		expect(shown).toMatch(/^([A-Z2-7]{7}-){7}[A-Z2-7]{7}$/);
		expect(parseRecoveryKey(shown)?.equals(KEY)).toBe(true);
		// the way someone retypes it: lower case, spaces, no dashes
		expect(
			parseRecoveryKey(shown.toLowerCase().replace(/-/g, " "))?.equals(KEY),
		).toBe(true);
		expect(recoveryPassphrase(KEY)).toBe(shown.replace(/-/g, ""));
	});

	test("a typo, a short key and the wrong checksum are refused, never guessed", () => {
		const shown = formatRecoveryKey(KEY);
		const flipped = `${shown.startsWith("A") ? "B" : "A"}${shown.slice(1)}`;
		expect(parseRecoveryKey(flipped)).toBeNull();
		expect(parseRecoveryKey(shown.slice(0, -1))).toBeNull();
		expect(parseRecoveryKey(`${shown}A`)).toBeNull();
		expect(parseRecoveryKey("")).toBeNull();
		expect(parseRecoveryKey("0".repeat(56))).toBeNull();
	});

	test("new keys are random 32-byte keys that round-trip", () => {
		const a = newRecoveryKey();
		const b = newRecoveryKey();
		expect(a.length).toBe(32);
		expect(a.equals(b)).toBe(false);
		expect(parseRecoveryKey(formatRecoveryKey(a))?.equals(a)).toBe(true);
	});
});

describe("the kit", () => {
	test("the text has the recovery key, the repository password, neod's recovery code, the date, the partition UUID and the 5 lines of how-to", () => {
		const text = renderKitText(MATERIAL);
		for (const part of [
			MATERIAL.recoveryKey,
			MATERIAL.resticPassword as string,
			MATERIAL.neoRecoveryCode as string,
			"2026-11-27",
			MATERIAL.partUuid,
		])
			expect(text).toContain(part);
		const steps = text.split("\n").filter((l) => /^[1-5]\. /.test(l));
		expect(steps).toHaveLength(5);
		expect(text).toMatch(/restore-header/);
		expect(text).toMatch(/passwd/);
	});

	test("the backup step works without the NUC: it lists one machine's snapshots with restic, restores a chosen id and checks it with sha256sum (review 7, N2-m4)", () => {
		const text = renderKitText(MATERIAL);
		const step = text.split("\n").find((l) => l.includes("restic -r")) ?? "";
		expect(step).toContain(
			"restic -r <backup folder on the NAS> snapshots --tag vm:<machine uuid>",
		);
		expect(step).toContain("restore <snapshot id> --target <folder>");
		expect(step).toContain("sha256sum -c SHA256SUMS");
		expect(step).toContain("Do not use `latest`");
		// the case the kit is for: the NUC, and with it neo's Backups list, is gone
		expect(step).not.toMatch(/Backups list/);
	});

	test("a piece the host does not have says so instead of showing an empty line", () => {
		const text = renderKitText({
			...MATERIAL,
			resticPassword: null,
			neoRecoveryCode: null,
		});
		expect(text).toMatch(/no backup repository is set up/);
		expect(text).toMatch(/not kept on this host/);
	});

	test("the page is one self-contained document with everything escaped, no script and no link", () => {
		const html = renderKitHtml({
			...MATERIAL,
			resticPassword: '<img src=x onerror="1">&',
		});
		expect(html).toContain("<!doctype html>");
		expect(html).toContain("&lt;img src=x onerror=&quot;1&quot;&gt;&amp;");
		expect(html).not.toContain("<img");
		expect(html).not.toMatch(/<script|<link|https?:\/\//i);
		expect(html).toContain(MATERIAL.recoveryKey);
		expect(html).toContain(MATERIAL.partUuid);
		// where to save it: not on the host's own disk (m12)
		expect(html).toContain(
			"never to this host&apos;s own disk".replace("&apos;", "'"),
		);
		expect(html.match(/<li>/g)).toHaveLength(5);
	});
});
