import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
	ENCRYPT_IN_PLACE_DOC,
	ENCRYPT_IN_PLACE_INTRO,
	ENCRYPT_IN_PLACE_SSD_NOTE,
	encryptInPlaceSteps,
	reencryptLine,
} from "./encrypt-in-place-help.js";
import type { ReencryptProgress } from "./preboot.js";

const progress = (o: Partial<ReencryptProgress> = {}): ReencryptProgress => ({
	state: "running",
	bytesDone: 250,
	bytesTotal: 1000,
	rateBps: 50_000_000,
	etaSeconds: 7200,
	at: 1_766_300_000_000,
	...o,
});

describe("encryptInPlaceSteps", () => {
	test("names the partition when it looks like one, else a placeholder", () => {
		const cmds = (part?: string) =>
			encryptInPlaceSteps(part).flatMap((s) => (s.command ? [s.command] : []));
		expect(cmds("/dev/nvme0n1p2")[0]).toBe(
			"sudo neo-preboot inplace check --root-part /dev/nvme0n1p2",
		);
		for (const bad of [
			undefined,
			"",
			"/dev/sda2; rm -rf /",
			"sda2",
			"/dev/sda",
		])
			expect(cmds(bad)[0]).toContain("/dev/<root partition>");
	});
	test("goes check, split, encrypt, status, recovery, in that order, with real commands", () => {
		const steps = encryptInPlaceSteps("/dev/sda2");
		expect(steps.map((s) => s.title)).toEqual([
			"Check",
			"Split /boot off",
			"Request the encryption",
			"Follow the pass",
			"Recovery key and header backup",
		]);
		expect(
			steps.map((s) => s.command?.split(" ").slice(0, 4).join(" ")),
		).toEqual([
			"sudo neo-preboot inplace check",
			"sudo neo-preboot inplace split",
			"sudo neo-preboot inplace encrypt",
			"sudo neo-preboot inplace status",
			"sudo neo-unlock recovery-kit &&",
		]);
	});
	test("says there is no button, and the SSD caveat", () => {
		expect(ENCRYPT_IN_PLACE_INTRO).toContain("no button");
		expect(ENCRYPT_IN_PLACE_SSD_NOTE).toContain("remapped");
		expect(ENCRYPT_IN_PLACE_SSD_NOTE).toContain("new disk");
	});
	test("tells what the host really does: it waits at the prompt, the one-time code, 24 hours, not tested on a real disk", () => {
		expect(ENCRYPT_IN_PLACE_INTRO).toContain("waits at the password prompt");
		expect(ENCRYPT_IN_PLACE_INTRO).toContain("one-time code");
		expect(ENCRYPT_IN_PLACE_INTRO).toContain("not yet on a real disk");
		// every computer without encryption shows this card: it must not read as an offer
		expect(ENCRYPT_IN_PLACE_INTRO).toContain("nothing happens by itself");
		expect(ENCRYPT_IN_PLACE_INTRO).toContain(
			"Do not use the steps below on a real computer yet",
		);
		const encrypt = encryptInPlaceSteps("/dev/sda2").find(
			(s) => s.title === "Request the encryption",
		);
		expect(encrypt?.text).toContain("one-time code");
		expect(encrypt?.text).toContain("24 hours");
		const doc = readFileSync(ENCRYPT_IN_PLACE_DOC, "utf8");
		expect(doc).toContain("ONE-TIME CODE");
		expect(doc).toContain("waits there");
		// no claim the tests of the doc's own page contradict
		expect(doc).not.toContain("plain and complete or LUKS; the in-place");
		expect(doc).not.toContain("with a power cut at every step");
		expect(doc).not.toContain('say "boot split not finished"');
	});
	test("never sends people to print the step record: it holds the hash of the one-time code", () => {
		const doc = readFileSync(ENCRYPT_IN_PLACE_DOC, "utf8");
		expect(doc).not.toMatch(/\b(cat|less|more|head|tail)\b[^\n]*inplace\.json/);
		expect(doc).toContain("ONE-TIME CODE: XXXX-XXXX-XXXX-XXXX");
		expect(doc).toMatch(/not\s+print or paste the step record/);
		for (const s of encryptInPlaceSteps("/dev/sda2"))
			expect(s.text).not.toMatch(/inplace\.json/);
		expect(ENCRYPT_IN_PLACE_INTRO).not.toMatch(/inplace\.json/);
	});
	test("every command it prints exists in the CLI and in the doc", () => {
		const cli = readFileSync("install/preboot/neo-preboot", "utf8");
		const doc = readFileSync(ENCRYPT_IN_PLACE_DOC, "utf8");
		for (const s of encryptInPlaceSteps("/dev/sda2")) {
			for (const part of (s.command ?? "").split("&&")) {
				const m = /neo-preboot inplace (\w+)/.exec(part);
				if (m) expect(cli).toContain(m[1] as string);
				expect(doc).toContain(part.trim());
			}
		}
	});
});

describe("reencryptLine", () => {
	test("running: percent, speed, time left", () => {
		expect(reencryptLine(progress())).toBe(
			"Encrypting in the background: 25 %, 50 MB/s, about 2 h left",
		);
		expect(reencryptLine(progress({ etaSeconds: 600, rateBps: 0 }))).toBe(
			"Encrypting in the background: 25 %, about 10 min left",
		);
		expect(reencryptLine(progress({ etaSeconds: null }))).toBe(
			"Encrypting in the background: 25 %, 50 MB/s",
		);
	});
	test("an empty total is 0 %, and 100 % never shows more", () => {
		expect(reencryptLine(progress({ bytesTotal: 0 }))).toContain("0 %");
		expect(reencryptLine(progress({ bytesDone: 2000 }))).toContain("100 %");
	});
	test("paused, failed and done say what to do", () => {
		expect(reencryptLine(progress({ state: "paused" }))).toContain(
			"sudo neo-preboot inplace resume",
		);
		const failed = reencryptLine(progress({ state: "failed" }));
		// the unit restarts on failure every 30 s (units/neo-preboot-reencrypt.service); the line says no more than that
		expect(failed).toContain("every 30 seconds");
		expect(failed).not.toContain("by itself");
		expect(
			readFileSync(
				"install/preboot/units/neo-preboot-reencrypt.service",
				"utf8",
			),
		).toMatch(/Restart=on-failure\nRestartSec=30\n/);
		expect(reencryptLine(progress({ state: "done" }))).toContain(
			"recovery key",
		);
	});
});
