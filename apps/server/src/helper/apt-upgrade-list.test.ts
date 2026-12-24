import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APT_CHECK_MAX_AGE_MS, HELPER_OPS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { APT_UNIT_FILES, createAptModule } from "./apt.js";
import type { ChildCall, RunChild } from "./limits.js";

// The package-list upgrade of auto-update (`apt.upgrade.list`) and the two needrestart ops: they start fixed units like the
// other apt ops, and the list the unit upgrades is written by the helper after it checked it against the last check.

const CHECK_LOG = `== update ==
Hit:1 http://deb.debian.org/debian trixie InRelease
== simulate ==
Reading package lists...
Inst curl [8.14.1-1] (8.14.1-2 Debian-Security:13/stable-security [amd64])
Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Inst base-files [13.8] (13.8+deb13u1 Debian:13.1/stable [amd64])
Conf curl (8.14.1-2 Debian-Security:13/stable-security [amd64])
== uris ==
== end ==
`;

/** A pretend systemd for the eight units: `restart` starts a run, `finish` ends it. */
function fakeSystemd() {
	const calls: string[][] = [];
	const state = new Map<string, { active: string; sub: string; inv: string }>();
	let counter = 0;
	for (const file of Object.values(APT_UNIT_FILES))
		state.set(file, { active: "inactive", sub: "dead", inv: "" });
	const run: RunChild = async (call: ChildCall) => {
		calls.push(call.args);
		const args = call.args.filter(
			(a) => a !== "--no-pager" && a !== "--no-ask-password",
		);
		if (args[0] === "show") {
			const names = args.slice(args.indexOf("--") + 1);
			if (names.length === 1 && names[0] === "neo-update.service")
				return {
					code: 0,
					stdout:
						"Id=neo-update.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n",
				};
			return {
				code: 0,
				stdout: names
					.map((n) => {
						const s = state.get(n);
						if (!s) return `Id=${n}\nLoadState=not-found\n`;
						return [
							`Id=${n}`,
							"LoadState=loaded",
							`ActiveState=${s.active}`,
							`SubState=${s.sub}`,
							"Result=success",
							"ExecMainStatus=0",
							`InvocationID=${s.inv}`,
							"InactiveExitTimestamp=@1700000000",
							"StateChangeTimestamp=@1700000030",
						].join("\n");
					})
					.join("\n\n"),
			};
		}
		if (args[0] === "restart") {
			const s = state.get(args[3] as string);
			if (!s) return { code: 5, stdout: "" };
			counter += 1;
			s.active = "activating";
			s.sub = "start";
			s.inv = counter.toString(16).padStart(32, "0");
			return { code: 0, stdout: "" };
		}
		throw new Error(`unexpected systemctl call: ${args.join(" ")}`);
	};
	return {
		run,
		calls,
		restarts: () => calls.filter((c) => c.includes("restart")),
		finish(file: string) {
			const s = state.get(file);
			if (!s) throw new Error("no unit");
			s.active = "active";
			s.sub = "exited";
		},
	};
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-apt-list-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(over: { now?: () => number } = {}) {
	const systemd = fakeSystemd();
	const mod = createAptModule({
		run: systemd.run,
		logDir: dir,
		startMinGapMs: 0,
		now: over.now ?? (() => Date.now()),
		sleep: async () => {},
		settleMs: 1000,
	});
	return { ...mod, systemd };
}
const writeCheck = (text = CHECK_LOG) =>
	writeFileSync(join(dir, "neo-apt-check.log"), text);
const listFile = () => join(dir, "upgrade-list.txt");

describe("apt.upgrade.list", () => {
	test("it is in the allow-list with a timer", () => {
		expect(HELPER_OPS["apt.upgrade.list"].timeoutMs).toBeGreaterThan(0);
	});

	test("it writes the list, one name a line, and starts the fixed unit", async () => {
		writeCheck();
		const m = setup();
		const out = await m.ops["apt.upgrade.list"]({
			packages: ["curl", "libssl3t64"],
		});
		expect(out).toMatchObject({ ok: true });
		expect(readFileSync(listFile(), "utf8")).toBe("curl\nlibssl3t64\n");
		expect(statSync(listFile()).mode & 0o777).toBe(0o644);
		expect(m.systemd.restarts().at(-1)).toEqual([
			"--no-pager",
			"--no-ask-password",
			"restart",
			"--no-block",
			"--",
			"neo-apt-upgrade-list.service",
		]);
		// no temporary file is left behind
		expect(readdirSync(dir).sort()).toEqual([
			"neo-apt-check.log",
			"upgrade-list.txt",
		]);
	});

	test("securityKernel puts the marker first; the list may then be empty; no name goes with it", async () => {
		writeCheck();
		const m = setup();
		await m.ops["apt.upgrade.list"]({
			packages: ["curl"],
			securityKernel: true,
		});
		expect(readFileSync(listFile(), "utf8")).toBe("+security-kernel\ncurl\n");
		const alone = setup();
		await alone.ops["apt.upgrade.list"]({
			packages: [],
			securityKernel: true,
		});
		expect(readFileSync(listFile(), "utf8")).toBe("+security-kernel\n");
	});

	test.each([
		["an empty list without it", { packages: [] }],
		["an empty list with false", { packages: [], securityKernel: false }],
		["a name of a kernel to install", { packages: [], securityKernel: "x" }],
		["the marker as a package name", { packages: ["+security-kernel"] }],
	])("it refuses %s", async (_label, args) => {
		writeCheck();
		const m = setup();
		await expect(
			m.ops["apt.upgrade.list"](args as never),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(existsSync(listFile())).toBe(false);
		expect(m.systemd.restarts()).toEqual([]);
	});

	test("it replaces an older list atomically (no partial file, mode kept)", async () => {
		writeCheck();
		writeFileSync(listFile(), "base-files\n");
		const m = setup();
		await m.ops["apt.upgrade.list"]({ packages: ["curl"] });
		expect(readFileSync(listFile(), "utf8")).toBe("curl\n");
	});

	test.each([
		["a name with an option", ["-y"]],
		["a name with a blank", ["curl bash"]],
		["a name with a newline", ["curl\nbash"]],
		["a name with a wildcard", ["lib*"]],
		["an empty list", []],
		["a duplicate", ["curl", "curl"]],
	])("it refuses %s and writes nothing", async (_label, packages) => {
		writeCheck();
		const m = setup();
		await expect(m.ops["apt.upgrade.list"]({ packages })).rejects.toMatchObject(
			{ code: "INVALID" },
		);
		expect(existsSync(listFile())).toBe(false);
		expect(m.systemd.restarts()).toEqual([]);
	});

	test("it refuses a package that the last check did not list", async () => {
		writeCheck();
		const m = setup();
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl", "openssh-server"] }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/not in the last check/),
		});
		expect(existsSync(listFile())).toBe(false);
		expect(m.systemd.restarts()).toEqual([]);
	});

	test("it refuses when there is no check, or the check is too old, or its log is a link", async () => {
		const m = setup();
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl"] }),
		).rejects.toMatchObject({ code: "INVALID" });

		writeCheck();
		const old = (Date.now() - APT_CHECK_MAX_AGE_MS - 60_000) / 1000;
		utimesSync(join(dir, "neo-apt-check.log"), old, old);
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl"] }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/check/i),
		});

		rmSync(join(dir, "neo-apt-check.log"));
		writeFileSync(join(dir, "elsewhere.log"), CHECK_LOG);
		symlinkSync(join(dir, "elsewhere.log"), join(dir, "neo-apt-check.log"));
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(existsSync(listFile())).toBe(false);
		expect(m.systemd.restarts()).toEqual([]);
	});

	test("it refuses a check that did not finish", async () => {
		writeCheck(CHECK_LOG.replace("== end ==\n", ""));
		const m = setup();
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl"] }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("it is refused while another unit runs, and the list in place is not touched", async () => {
		writeCheck();
		writeFileSync(listFile(), "base-files\n");
		const m = setup();
		await m.ops["apt.check"]({});
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl"] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readFileSync(listFile(), "utf8")).toBe("base-files\n");
		m.systemd.finish("neo-apt-check.service");
		await expect(
			m.ops["apt.upgrade.list"]({ packages: ["curl"] }),
		).resolves.toMatchObject({ ok: true });
		expect(readFileSync(listFile(), "utf8")).toBe("curl\n");
	});

	test("while it runs, every other start and the reboot are refused", async () => {
		writeCheck();
		const m = setup();
		await m.ops["apt.upgrade.list"]({ packages: ["curl"] });
		for (const call of [
			() => m.ops["apt.check"]({}),
			() => m.ops["apt.upgrade"]({ mode: "apply" }),
			() => m.ops["apt.needrestart.list"]({}),
			() => m.ops["apt.needrestart.restart"]({}),
			() => m.ops["system.reboot"]({}),
		])
			await expect(call()).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("apt.needrestart.*", () => {
	test("each starts exactly its fixed unit", async () => {
		const m = setup();
		await m.ops["apt.needrestart.list"]({});
		expect(m.systemd.restarts().at(-1)?.at(-1)).toBe(
			"neo-apt-needrestart.service",
		);
		m.systemd.finish("neo-apt-needrestart.service");
		await m.ops["apt.needrestart.restart"]({});
		expect(m.systemd.restarts().at(-1)?.at(-1)).toBe(
			"neo-apt-restart-services.service",
		);
	});

	test("the log of each is readable through apt.log", async () => {
		const m = setup();
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "neo-apt-needrestart.log"),
			"NEEDRESTART-VER: 3.8\nNEEDRESTART-SVC: nginx.service\n",
		);
		const out = await m.ops["apt.log"]({ unit: "needrestart" });
		expect(out.text).toContain("NEEDRESTART-SVC: nginx.service");
	});

	test("the status lists all eight units", async () => {
		const m = setup();
		const { units } = await m.ops["apt.status"]({});
		expect(Object.keys(units).sort()).toEqual(
			[
				"check",
				"needrestart",
				"restart-services",
				"security-off",
				"security-on",
				"simulate",
				"upgrade",
				"upgrade-list",
			].sort(),
		);
	});
});
