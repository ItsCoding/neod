import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	gz,
	releaseEntries,
	releaseTarGz,
	tarBytes,
} from "../updates/fixtures.js";
import type { ChildCall } from "./child.js";
import { createNeoUpdateModule, type NeoUpdateDeps } from "./neo-update.js";
import type { Handlers } from "./ops.js";
import { runOp } from "./ops.js";

const sha = (buffer: Buffer) =>
	createHash("sha256").update(buffer).digest("hex");

let dir: string;
let calls: ChildCall[];
let unitActive: boolean;
let systemdRunCode: number;
/** What `systemctl show` of the five apt units prints, and its exit code. */
let aptShow: string;
let showCode: number;

const aptBlock = (id: string, active: string, sub: string, load = "loaded") =>
	`Id=${id}\nLoadState=${load}\nActiveState=${active}\nSubState=${sub}\n`;
const APT_IDLE = [
	"neo-apt-check.service",
	"neo-apt-upgrade.service",
	"neo-apt-simulate.service",
	"neo-apt-security-on.service",
	"neo-apt-security-off.service",
]
	.map((id, i) =>
		// one finished run (active, exited) and the rest never started: neither blocks an update
		i === 0
			? aptBlock(id, "active", "exited")
			: aptBlock(id, "inactive", "dead"),
	)
	.join("\n");

const path = (name: string) => join(dir, name);

function make(over: Partial<NeoUpdateDeps> = {}) {
	const uid = process.getuid?.() ?? 0;
	const deps: NeoUpdateDeps = {
		uploadsDir: path("uploads"),
		backupsDir: path("backups"),
		rootDir: path("root"),
		releasesDir: path("releases"),
		currentLink: path("current"),
		scriptsDir: path("scripts"),
		passwd: path("passwd"),
		neoUser: "neo",
		rootUid: uid,
		systemdRun: "/usr/bin/systemd-run",
		systemctl: "/usr/bin/systemctl",
		run: async (call) => {
			calls.push(call);
			if (call.file.endsWith("systemctl") && call.args.includes("show"))
				return { code: showCode, stdout: aptShow };
			if (call.file.endsWith("systemctl"))
				return { code: unitActive ? 0 : 3, stdout: "" };
			return { code: systemdRunCode, stdout: "" };
		},
		// no /proc here: the descriptor is the pending file, as far as a test can know
		resolveFd: async () =>
			join(realpathSync(path("uploads")), "pending.tar.gz"),
		hostArch: "amd64",
		now: () => 1_700_000_000_000,
		newRunId: () => "0123456789abcdef",
		maxBytes: 50 * 1024 * 1024,
		...over,
	};
	const module = createNeoUpdateModule(deps);
	return { deps, ops: module.ops as Handlers };
}

function put(buffer: Buffer, mode = 0o600) {
	writeFileSync(path("uploads/pending.tar.gz"), buffer, { mode });
	chmodSync(path("uploads/pending.tar.gz"), mode);
}

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-update-")));
	for (const name of ["uploads", "backups", "root", "releases", "scripts"])
		mkdirSync(path(name), { mode: 0o755 });
	chmodSync(path("root"), 0o755);
	writeFileSync(
		path("passwd"),
		`root:x:0:0::/root:/bin/sh\nneo:x:${process.getuid?.() ?? 0}:1::/var/lib/neo:/usr/sbin/nologin\n`,
	);
	for (const script of ["run.sh", "rollback.sh"])
		writeFileSync(path(`scripts/${script}`), "#!/bin/sh\n", { mode: 0o755 });
	calls = [];
	unitActive = false;
	systemdRunCode = 0;
	aptShow = APT_IDLE;
	showCode = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rootFiles = () => readdirSync(path("root")).sort();

describe("neo.update.stage", () => {
	test("copies, hashes, scans and unpacks into root's folder, and leaves only `staged`", async () => {
		const tarball = releaseTarGz({ version: "0.0.0-new0001", migrations: 31 });
		put(tarball);
		const { ops } = make();
		const scan = await ops["neo.update.stage"]({ sha256: sha(tarball) });
		expect(scan).toMatchObject({
			version: "0.0.0-new0001",
			arch: "amd64",
			migrations: 31,
		});
		expect(rootFiles()).toEqual(["staged"]);
		expect(readFileSync(path("root/staged/neo/VERSION"), "utf8")).toBe(
			"0.0.0-new0001\n",
		);
		expect(
			statSync(path("root/staged/neo/install/install.sh")).mode & 0o777,
		).toBe(0o755);
		// the uploaded file is left to its owner
		expect(existsSync(path("uploads/pending.tar.gz"))).toBe(true);
	});

	test("a second stage replaces the first", async () => {
		const { ops } = make();
		for (const version of ["0.0.0-one0001", "0.0.0-two0002"]) {
			const tarball = releaseTarGz({ version });
			put(tarball);
			await ops["neo.update.stage"]({ sha256: sha(tarball) });
		}
		expect(readFileSync(path("root/staged/neo/VERSION"), "utf8")).toBe(
			"0.0.0-two0002\n",
		);
		expect(rootFiles()).toEqual(["staged"]);
	});

	test("a wrong checksum is refused and leaves nothing, and keeps an earlier staged release", async () => {
		const { ops } = make();
		const first = releaseTarGz({ version: "0.0.0-one0001" });
		put(first);
		await ops["neo.update.stage"]({ sha256: sha(first) });
		const second = releaseTarGz({ version: "0.0.0-two0002" });
		put(second);
		await expect(
			ops["neo.update.stage"]({ sha256: sha(first) }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("checksum"),
		});
		expect(rootFiles()).toEqual(["staged"]);
		expect(readFileSync(path("root/staged/neo/VERSION"), "utf8")).toBe(
			"0.0.0-one0001\n",
		);
	});

	test("a release for the other architecture is refused", async () => {
		const tarball = releaseTarGz({ arch: "arm64" });
		put(tarball);
		await expect(
			make().ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("built for arm64"),
		});
		expect(rootFiles()).toEqual([]);
	});

	test("a hostile archive with the right checksum is refused before anything is unpacked", async () => {
		const tarball = gz(
			tarBytes([
				...releaseEntries(),
				{ name: "neo/web/escape", type: "2", linkname: "../../../../etc" },
				{ name: "neo/web/escape/passwd", content: "x" },
			]),
		);
		put(tarball);
		await expect(
			make().ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(rootFiles()).toEqual([]);
	});

	test("not gzip at all, with the right checksum, leaves nothing", async () => {
		const junk = Buffer.from("this is not a release");
		put(junk);
		await expect(
			make().ops["neo.update.stage"]({ sha256: sha(junk) }),
		).rejects.toBeTruthy();
		expect(rootFiles()).toEqual([]);
	});

	test("the uploaded file must be a regular file of neod's that nobody else can write", async () => {
		const tarball = releaseTarGz();
		const { ops } = make();
		put(tarball, 0o666);
		await expect(
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "INVALID" });
		put(tarball, 0o620);
		await expect(
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "INVALID" });
		// another owner
		put(tarball);
		const other = make({ passwd: path("other-passwd") });
		writeFileSync(
			path("other-passwd"),
			`neo:x:${(process.getuid?.() ?? 0) + 1}:1::/:/bin/false\n`,
		);
		await expect(
			other.ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "INVALID" });
		// no neo user at all
		writeFileSync(path("other-passwd"), "root:x:0:0::/:/bin/sh\n");
		await expect(
			other.ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rootFiles()).toEqual([]);
	});

	test("a link in place of the uploaded file, a missing file and a folder are refused", async () => {
		const { ops } = make();
		const tarball = releaseTarGz();
		writeFileSync(path("elsewhere"), tarball);
		symlinkSync(path("elsewhere"), path("uploads/pending.tar.gz"));
		await expect(
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toBeTruthy();
		rmSync(path("uploads/pending.tar.gz"));
		await expect(
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		mkdirSync(path("uploads/pending.tar.gz"));
		await expect(
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toBeTruthy();
		expect(rootFiles()).toEqual([]);
	});

	test("a file over the size limit is refused", async () => {
		const tarball = releaseTarGz();
		put(tarball);
		await expect(
			make({ maxBytes: 100 }).ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("root's folder must exist and be root's alone", async () => {
		const tarball = releaseTarGz();
		put(tarball);
		rmSync(path("root"), { recursive: true });
		await expect(
			make().ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		mkdirSync(path("root"));
		chmodSync(path("root"), 0o777);
		await expect(
			make().ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		chmodSync(path("root"), 0o755);
		const foreign = make({ rootUid: (process.getuid?.() ?? 0) + 1 });
		await expect(
			foreign.ops["neo.update.stage"]({ sha256: sha(tarball) }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("two stages at once: the second is refused", async () => {
		const tarball = releaseTarGz();
		put(tarball);
		const { ops } = make();
		const results = await Promise.allSettled([
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
			ops["neo.update.stage"]({ sha256: sha(tarball) }),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		const rejected = results.find(
			(r) => r.status === "rejected",
		) as PromiseRejectedResult;
		expect(rejected.reason).toMatchObject({ code: "CONFLICT" });
	});
});

describe("neo.update.apply", () => {
	async function staged(
		version = "0.0.0-new0001",
		over: Partial<NeoUpdateDeps> = {},
	) {
		const tarball = releaseTarGz({ version });
		put(tarball);
		const made = make(over);
		await made.ops["neo.update.stage"]({ sha256: sha(tarball) });
		return made;
	}

	test("starts the unit with a fixed command line and writes the status first", async () => {
		const { ops } = await staged();
		const result = await ops["neo.update.apply"]({});
		expect(result).toEqual({ runId: "0123456789abcdef" });
		const run = calls.find((c) => c.file.endsWith("systemd-run"));
		expect(run?.args).toEqual([
			"--no-ask-password",
			"--quiet",
			"--unit=neo-update",
			"--description=neod update to 0.0.0-new0001",
			"--collect",
			"--no-block",
			`--property=StandardOutput=file:${path("root/install.log")}`,
			"--property=StandardError=inherit",
			"--",
			path("scripts/run.sh"),
			"0123456789abcdef",
		]);
		const status = JSON.parse(readFileSync(path("root/status.json"), "utf8"));
		expect(status).toMatchObject({
			runId: "0123456789abcdef",
			kind: "update",
			state: "starting",
			version: "0.0.0-new0001",
		});
		expect(statSync(path("root/status.json")).mode & 0o777).toBe(0o644);
	});

	test("nothing staged: refused, nothing started", async () => {
		await expect(make().ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a staged tree that was touched is refused", async () => {
		const { ops } = await staged();
		chmodSync(path("root/staged/neo/install/install.sh"), 0o775);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		chmodSync(path("root/staged/neo/install/install.sh"), 0o755);
		rmSync(path("root/staged/neo/install/install.sh"));
		symlinkSync("/bin/sh", path("root/staged/neo/install/install.sh"));
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a staged tree owned by somebody else is refused", async () => {
		const { deps } = await staged();
		const other = createNeoUpdateModule({
			...deps,
			rootUid: (process.getuid?.() ?? 0) + 1,
		});
		await expect(
			other.ops["neo.update.apply"]?.({} as never),
		).rejects.toBeTruthy();
	});

	test("the update scripts must be installed, root's, and executable", async () => {
		const { ops } = await staged();
		chmodSync(path("scripts/run.sh"), 0o666);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		chmodSync(path("scripts/run.sh"), 0o644);
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		rmSync(path("scripts/run.sh"));
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a run that is still going is not started over, and its status is left alone", async () => {
		const { ops } = await staged();
		writeFileSync(path("root/status.json"), '{"runId":"aaaaaaaaaaaaaaaa"}');
		unitActive = true;
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(path("root/status.json"), "utf8")).toBe(
			'{"runId":"aaaaaaaaaaaaaaaa"}',
		);
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a package update that runs or starts (any of the five apt units) blocks the update and leaves the status alone", async () => {
		const { ops } = await staged();
		writeFileSync(path("root/status.json"), '{"runId":"aaaaaaaaaaaaaaaa"}');
		for (const [active, sub] of [
			["activating", "start"],
			["active", "running"],
			["deactivating", "stop-sigterm"],
			["reloading", "reload"],
		]) {
			aptShow = `${APT_IDLE}\n${aptBlock("neo-apt-simulate.service", active as string, sub as string)}`;
			await expect(
				ops["neo.update.apply"]({}),
				`${active}/${sub}`,
			).rejects.toMatchObject({ code: "CONFLICT" });
		}
		expect(readFileSync(path("root/status.json"), "utf8")).toBe(
			'{"runId":"aaaaaaaaaaaaaaaa"}',
		);
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("an apt unit that finished (active, exited) or is not installed does not block; systemd not answering does", async () => {
		const { ops } = await staged();
		aptShow = `${APT_IDLE}\n${aptBlock("neo-apt-upgrade.service", "inactive", "dead", "not-found")}`;
		await expect(ops["neo.update.apply"]({})).resolves.toBeDefined();
		const next = await staged("0.0.0-new0002");
		showCode = 1;
		await expect(next.ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a unit that cannot be started leaves a failed status and an error", async () => {
		const { ops } = await staged();
		systemdRunCode = 1;
		await expect(ops["neo.update.apply"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(
			JSON.parse(readFileSync(path("root/status.json"), "utf8")),
		).toMatchObject({ state: "failed" });
	});

	test("takes no arguments: anything else is refused by the schema", async () => {
		const { deps } = await staged();
		const handlers = createNeoUpdateModule(deps).ops as Handlers;
		await expect(
			runOp(handlers, "neo.update.apply", { dir: "/tmp" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("neo.update.rollback", () => {
	function releases(names: string[], active: string) {
		for (const name of names)
			mkdirSync(path(`releases/${name}`), { mode: 0o755 });
		symlinkSync(`releases/${active}`, path("current"));
	}

	test("switches to another installed release with a fixed command line", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		const { ops } = make();
		const result = await ops["neo.update.rollback"]({
			release: "0.0.0-old0001",
			restoreDatabase: false,
		});
		expect(result).toEqual({ runId: "0123456789abcdef" });
		const run = calls.find((c) => c.file.endsWith("systemd-run"));
		expect(run?.args.slice(-4)).toEqual([
			path("scripts/rollback.sh"),
			"0123456789abcdef",
			"0.0.0-old0001",
			"no-db",
		]);
		expect(
			JSON.parse(readFileSync(path("root/status.json"), "utf8")),
		).toMatchObject({ kind: "rollback", version: "0.0.0-old0001" });
	});

	test("refuses the running release, an unknown one, and a name that is a hidden folder", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		mkdirSync(path("releases/.0.0.0-x.new"));
		const { ops } = make();
		await expect(
			ops["neo.update.rollback"]({
				release: "0.0.0-new0002",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			ops["neo.update.rollback"]({
				release: "9.9.9-nope000",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			ops["neo.update.rollback"]({
				release: ".0.0.0-x.new",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a path, not a version, is refused by the schema", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		const { deps } = make();
		const handlers = createNeoUpdateModule(deps).ops as Handlers;
		for (const release of [
			"../../etc",
			"/opt/neo/releases/0.0.0-old0001",
			"a b",
			"",
		])
			await expect(
				runOp(handlers, "neo.update.rollback", {
					release,
					restoreDatabase: false,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("with the database copy: the copy must exist and be a regular file of neod's", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		const { ops } = make();
		await expect(
			ops["neo.update.rollback"]({
				release: "0.0.0-old0001",
				restoreDatabase: true,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		writeFileSync(path("backups/pre-update-0.0.0-old0001.db"), "db", {
			mode: 0o600,
		});
		const result = await ops["neo.update.rollback"]({
			release: "0.0.0-old0001",
			restoreDatabase: true,
		});
		expect(result.runId).toBe("0123456789abcdef");
		expect(calls.find((c) => c.file.endsWith("systemd-run"))?.args.at(-1)).toBe(
			"with-db",
		);
	});

	test("a rollback while a package update runs is refused", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		aptShow = `${APT_IDLE}\n${aptBlock("neo-apt-upgrade.service", "activating", "start")}`;
		await expect(
			make().ops["neo.update.rollback"]({
				release: "0.0.0-old0001",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(calls.filter((c) => c.file.endsWith("systemd-run"))).toEqual([]);
	});

	test("a rollback while a run is going is refused", async () => {
		releases(["0.0.0-old0001", "0.0.0-new0002"], "0.0.0-new0002");
		unitActive = true;
		await expect(
			make().ops["neo.update.rollback"]({
				release: "0.0.0-old0001",
				restoreDatabase: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
