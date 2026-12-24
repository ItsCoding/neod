import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockTerminal } from "@neo/host";
import type { Machine, TerminalSession } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { TerminalTargets } from "../terminal/targets.js";
import { MachineFiles } from "./machines.js";
import { enrolMockMachines, mockMachineFiles } from "./mock.js";

const DEV = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01";
const MEDIA = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0b01";
const listed = [
	{ id: DEV, name: "dev-debian-01" },
	{ id: MEDIA, name: "media-server" },
] as Machine[];
const session = (id: string, target: string) =>
	({ id, target, state: "running" }) as TerminalSession;
const sessions = new Map([
	["devsession", session("devsession", "dev-debian-01")],
	["mediasessn", session("mediasessn", "media-server")],
]);

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-mock-machines-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const machinesOf = (stand: boolean) => {
	const driver = createMockTerminal();
	const spawn = vi.spyOn(driver as Required<typeof driver>, "spawnRemote");
	const files = new MachineFiles({
		host: () => undefined,
		registry: { get: (id) => sessions.get(id) },
		driver: () => driver,
		vmsEnabled: () => true,
		machines: () => listed,
		...(stand ? { build: mockMachineFiles(root) } : {}),
	});
	return { files, spawn };
};
const serve = (files: MachineFiles, id: string) =>
	files.forCall({ session: id }, { mutating: false, allow: () => {} });

describe("the files of the mock host's machines", () => {
	test("list and delete touch only the machine's own folder; nothing is run on this computer", async () => {
		const t = machinesOf(true);
		const dev = serve(t.files, "devsession");
		expect((await dev.home()).home).toBe("/home/user");
		const names = (await dev.list("/home/user")).entries.map((e) => e.name);
		expect(names).toContain("README.md");
		// a path of this computer is a path inside the machine's folder
		expect((await dev.list("/etc")).entries.map((e) => e.name).sort()).toEqual([
			"group",
			"hostname",
			"hosts",
			"passwd",
		]);
		expect(readFileSync(join(root, DEV, "etc", "hostname"), "utf8")).toBe(
			"dev-debian-01\n",
		);
		await dev.remove("/home/user/notes", true);
		expect(existsSync(join(root, DEV, "home", "user", "notes"))).toBe(false);
		expect(existsSync(join(root, DEV, "home", "user", "README.md"))).toBe(true);
		expect(t.spawn).not.toHaveBeenCalled();
	});

	test("one machine answers that Node.js is missing", async () => {
		const t = machinesOf(true);
		const media = serve(t.files, "mediasessn");
		await expect(media.list("/")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Node.js is not installed"),
		});
		expect(t.spawn).not.toHaveBeenCalled();
	});

	test("without the stand-in a machine's files are unavailable, and nothing is run on this computer", () => {
		const t = machinesOf(false);
		expect(() => serve(t.files, "devsession")).toThrow(
			"not available on the mock host",
		);
		expect(t.spawn).not.toHaveBeenCalled();
	});

	test("NEO_MOCK_MACHINES gives two machines of the seed terminal access", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		enrolMockMachines(db, 1);
		const targets = new TerminalTargets({ db, machines: () => listed });
		for (const id of [DEV, MEDIA])
			expect(targets.enrolmentOf({ id })?.user).toBe("user");
		db.$client.close();
	});
});
