import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	encryptHeader,
	HEADER_MAX_BYTES,
	makePrivateDir,
} from "../statelock/header-backup.js";
import { formatRecoveryKey, newRecoveryKey } from "../statelock/recovery.js";
import {
	RESTORE_PHRASE,
	type RestoreDeps,
	restoreHeader,
} from "./restore-header.js";

const DEVICE = "/dev/disk/by-partuuid/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-restore-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Run {
	deps: RestoreDeps;
	asked: string[];
	said: string[];
	cryptsetup: { args: string[]; headerAtCall: Buffer | null }[];
	answers: (string | null)[];
	mapperOpen: { on: boolean };
}

function setup(file: Buffer, answers: (string | null)[]): Run {
	const r: Run = {
		asked: [],
		said: [],
		cryptsetup: [],
		answers,
		mapperOpen: { on: false },
		deps: undefined as never,
	};
	r.deps = {
		device: DEVICE,
		file,
		ask: async (prompt) => {
			r.asked.push(prompt);
			return r.answers.shift() ?? null;
		},
		say: (t) => r.said.push(t),
		cryptsetup: async (args) => {
			const path = args[args.indexOf("--header-backup-file") + 1] as string;
			r.cryptsetup.push({
				args,
				headerAtCall: existsSync(path) ? readFileSync(path) : null,
			});
			return 0;
		},
		makeDir: () => makePrivateDir(root),
		mapperExists: async () => r.mapperOpen.on,
	};
	return r;
}

const HEADER = Buffer.from("LUKS-header-bytes-".repeat(100));

describe("restoreHeader", () => {
	test("the happy path runs luksHeaderRestore with the decrypted header and removes the temporary file", async () => {
		const key = newRecoveryKey();
		const r = setup(encryptHeader(HEADER, key), [
			formatRecoveryKey(key),
			RESTORE_PHRASE,
		]);
		expect(await restoreHeader(r.deps)).toBe(0);
		expect(r.cryptsetup).toHaveLength(1);
		const call = r.cryptsetup[0];
		expect(call?.args[0]).toBe("luksHeaderRestore");
		expect(call?.args).toContain("--batch-mode");
		expect(call?.args.at(-1)).toBe(DEVICE);
		expect(call?.headerAtCall?.equals(HEADER)).toBe(true);
		// the temporary folder is gone
		expect(existsSync(join(root))).toBe(true);
		expect(await import("node:fs").then((fs) => fs.readdirSync(root))).toEqual(
			[],
		);
		// neither the recovery key nor the header is printed
		expect(r.said.join("\n")).not.toContain(formatRecoveryKey(key));
		expect(r.said.join("\n")).not.toContain("LUKS-header-bytes");
	});

	test("the typed phrase is exactly `restore the header`", () => {
		expect(RESTORE_PHRASE).toBe("restore the header");
	});

	test("a recovery key with a bad checksum is refused and nothing runs", async () => {
		const key = newRecoveryKey();
		const typed = formatRecoveryKey(key);
		const bad = `${typed.slice(0, -1)}${typed.endsWith("A") ? "B" : "A"}`;
		const r = setup(encryptHeader(HEADER, key), [bad, RESTORE_PHRASE]);
		expect(await restoreHeader(r.deps)).not.toBe(0);
		expect(r.cryptsetup).toHaveLength(0);
		expect(r.asked).toHaveLength(1);
	});

	test("a valid recovery key that is not the one of this file is refused", async () => {
		const r = setup(encryptHeader(HEADER, newRecoveryKey()), [
			formatRecoveryKey(newRecoveryKey()),
			RESTORE_PHRASE,
		]);
		expect(await restoreHeader(r.deps)).not.toBe(0);
		expect(r.cryptsetup).toHaveLength(0);
	});

	test("without the phrase nothing runs", async () => {
		const key = newRecoveryKey();
		for (const answer of ["", "RESTORE", "restore", "yes", null]) {
			const r = setup(encryptHeader(HEADER, key), [
				formatRecoveryKey(key),
				answer,
			]);
			expect(await restoreHeader(r.deps)).not.toBe(0);
			expect(r.cryptsetup).toHaveLength(0);
		}
	});

	test("a file larger than the maximum is refused before anything is asked", async () => {
		const r = setup(Buffer.alloc(HEADER_MAX_BYTES + 1), []);
		expect(await restoreHeader(r.deps)).not.toBe(0);
		expect(r.asked).toHaveLength(0);
		expect(r.cryptsetup).toHaveLength(0);
	});

	test("an empty file and a file that is not a header backup are refused", async () => {
		const empty = setup(Buffer.alloc(0), []);
		expect(await restoreHeader(empty.deps)).not.toBe(0);
		const key = newRecoveryKey();
		const junk = setup(
			Buffer.from("this is not a header backup at all......"),
			[formatRecoveryKey(key), RESTORE_PHRASE],
		);
		expect(await restoreHeader(junk.deps)).not.toBe(0);
		expect(junk.cryptsetup).toHaveLength(0);
	});

	test("an open volume is not touched", async () => {
		const key = newRecoveryKey();
		const r = setup(encryptHeader(HEADER, key), [
			formatRecoveryKey(key),
			RESTORE_PHRASE,
		]);
		r.mapperOpen.on = true;
		expect(await restoreHeader(r.deps)).not.toBe(0);
		expect(r.asked).toHaveLength(0);
		expect(r.cryptsetup).toHaveLength(0);
	});

	test("the temporary folder is removed even when cryptsetup fails", async () => {
		const key = newRecoveryKey();
		const r = setup(encryptHeader(HEADER, key), [
			formatRecoveryKey(key),
			RESTORE_PHRASE,
		]);
		r.deps.cryptsetup = async () => 1;
		expect(await restoreHeader(r.deps)).not.toBe(0);
		expect(await import("node:fs").then((fs) => fs.readdirSync(root))).toEqual(
			[],
		);
		expect(r.said.join("\n")).toContain("could not restore");
	});

	test("the key is asked without echo and the phrase with echo", async () => {
		const key = newRecoveryKey();
		const echoes: boolean[] = [];
		const r = setup(encryptHeader(HEADER, key), [
			formatRecoveryKey(key),
			RESTORE_PHRASE,
		]);
		const ask = r.deps.ask;
		r.deps.ask = async (p, o) => {
			echoes.push(o.echo);
			return ask(p, o);
		};
		await restoreHeader(r.deps);
		expect(echoes).toEqual([false, true]);
	});
});
