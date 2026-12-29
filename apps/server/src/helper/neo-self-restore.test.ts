import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ChildCall } from "./child.js";
import {
	createNeoSelfRestoreModule,
	type NeoSelfRestoreDeps,
} from "./neo-self-restore.js";
import type { Handlers } from "./ops.js";
import { NOTHING_RUNS, systemdStandIn } from "./systemd-standin.js";

const ID = "20261215-0230";
let base: string;
let calls: ChildCall[];
let active: Set<string>;
let uidOfNeo: number;

const mine = process.getuid?.() ?? 0;
const staged = (...rest: string[]) =>
	join(base, "staging", "neo-self", ID, ...rest);

function stage() {
	for (const dir of [
		join(base, "staging", "neo-self"),
		staged(),
		staged("neo-self"),
		staged("neo-self", "database"),
		staged("neo-self", "vault-key"),
	])
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(staged("neo-self", "database", "neo.db"), "db");
	writeFileSync(staged("neo-self", "vault-key", "secret.key"), "key");
}

function module(over: Partial<NeoSelfRestoreDeps> = {}) {
	const passwd = join(base, "passwd");
	writeFileSync(
		passwd,
		`root:x:0:0::/root:/bin/sh\nneo:x:${uidOfNeo}:${uidOfNeo}::/var/lib/neo:/usr/sbin/nologin\n`,
	);
	const deps: NeoSelfRestoreDeps = {
		stagingRoot: join(base, "staging"),
		restoredRoot: join(base, "restored"),
		passwd,
		neoUser: "neo",
		systemdRun: "/usr/bin/systemd-run",
		systemctl: "/usr/bin/systemctl",
		node: "/opt/neo/node/bin/node",
		script: "/opt/neo/current/app/dist/backups/neo-self/swap-main.js",
		envFile: "/etc/neo/neo.env",
		run: async (call) => {
			calls.push(call);
			if (call.file.endsWith("systemctl")) {
				return systemdStandIn(
					Object.fromEntries([...active].map((u) => [u, { active: "active" }])),
				).run(call);
			}
			return { code: 0, stdout: "" };
		},
		...over,
	};
	return createNeoSelfRestoreModule(deps).ops[
		"neo.self.restore"
	] as NonNullable<Handlers["neo.self.restore"]>;
}

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-helper-self-"));
	calls = [];
	active = new Set();
	uidOfNeo = mine;
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("neo.self.restore", () => {
	test("is on the allow-list with a name and nothing else as its argument", () => {
		const op = HELPER_OPS["neo.self.restore"];
		expect(op.args.safeParse({ stagingId: ID }).success).toBe(true);
		expect(op.args.safeParse({ stagingId: ID, path: "/etc" }).success).toBe(
			false,
		);
		expect(op.args.safeParse({}).success).toBe(false);
	});

	test.each([
		"../../etc",
		"20261215-0230/../x",
		"/var/lib/neo/staging/neo-self/20261215-0230",
		"latest",
		"",
	])("refuses the name %j before it looks at anything", (name) => {
		expect(
			HELPER_OPS["neo.self.restore"].args.safeParse({ stagingId: name })
				.success,
		).toBe(false);
	});

	test("starts one transient unit with a fixed command, neod's environment file and the id as the only variable part", async () => {
		stage();
		expect(await module()({ stagingId: ID })).toEqual({ started: true });
		const start = calls.find((c) => c.file.endsWith("systemd-run"));
		expect(start?.args).toEqual([
			"--no-ask-password",
			"--quiet",
			"--unit=neo-self-restore",
			"--description=restore of neod from a backup",
			"--collect",
			"--no-block",
			"--property=EnvironmentFile=-/etc/neo/neo.env",
			"--",
			"/opt/neo/node/bin/node",
			"/opt/neo/current/app/dist/backups/neo-self/swap-main.js",
			ID,
		]);
	});

	test("refuses a staged folder that is not there", async () => {
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("refuses a staged folder that is a link", async () => {
		mkdirSync(join(base, "staging", "neo-self"), {
			recursive: true,
			mode: 0o700,
		});
		mkdirSync(join(base, "elsewhere"));
		symlinkSync(join(base, "elsewhere"), staged());
		await expect(module()({ stagingId: ID })).rejects.toThrow(
			"not a plain folder",
		);
		expect(calls).toEqual([]);
	});

	test("refuses a staging folder that is a link", async () => {
		mkdirSync(join(base, "staging"), { recursive: true, mode: 0o700 });
		mkdirSync(join(base, "elsewhere", ID), { recursive: true });
		symlinkSync(join(base, "elsewhere"), join(base, "staging", "neo-self"));
		await expect(module()({ stagingId: ID })).rejects.toThrow(
			"not a plain folder",
		);
	});

	test("refuses a staged folder that neod does not own", async () => {
		stage();
		uidOfNeo = mine + 1;
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("refuses a staged folder that others can write", async () => {
		stage();
		chmodSync(staged(), 0o777);
		await expect(module()({ stagingId: ID })).rejects.toBeInstanceOf(NeoError);
		expect(calls).toEqual([]);
	});

	test("refuses what the unit would refuse before it stops neod, so that the restore job hears of it while neod runs", async () => {
		stage();
		mkdirSync(join(base, "restored", `neo-before-${ID}`), { recursive: true });
		writeFileSync(join(base, "restored", `neo-before-${ID}`, "x"), "in use");
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("in use"),
		});
		rmSync(join(base, "restored"), { recursive: true });
		symlinkSync(base, join(base, "restored"));
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("not a plain folder"),
		});
		expect(calls).toEqual([]);
	});

	test("refuses a restore that holds no database", async () => {
		stage();
		rmSync(staged("neo-self", "database"), { recursive: true });
		await expect(module()({ stagingId: ID })).rejects.toThrow("no database");
	});

	test("refuses while another restore or an update runs", async () => {
		stage();
		active.add("neo-self-restore.service");
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		active.clear();
		// apt and the restore would write to the same system
		active.add("neo-apt-upgrade.service");
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		active.clear();
		active.add("neo-update.service");
		await expect(module()({ stagingId: ID })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(calls.some((c) => c.file.endsWith("systemd-run"))).toBe(false);
	});

	test("says so when the unit could not be started", async () => {
		stage();
		const failing = module({
			run: async (call) =>
				call.file.endsWith("systemctl")
					? { code: 0, stdout: NOTHING_RUNS }
					: { code: 1, stdout: "" },
		});
		await expect(failing({ stagingId: ID })).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("without a neo user there is nothing to restore into", async () => {
		stage();
		const passwd = join(base, "empty-passwd");
		writeFileSync(passwd, "root:x:0:0::/root:/bin/sh\n");
		await expect(module({ passwd })({ stagingId: ID })).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});
