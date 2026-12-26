import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { serveConnection } from "../../apps/server/src/memory/index/transport.js";

// Stage 80 (Memory's search index): the two units are the security surface, the stage runs here against stand-in commands in a
// temporary directory, verify's one request goes to a real socket, and uninstall and release are looked at as text or run.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(join(INSTALL, path), "utf8");
const UNITS = ["neo-memory.socket", "neo-memory.service"] as const;

/** The values of a key in a unit file (comment lines do not count). */
const directives = (text: string, key: string) =>
	text
		.split("\n")
		.filter((line) => !line.startsWith("#") && line.startsWith(`${key}=`))
		.map((line) => line.slice(key.length + 1));

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-memory-unit-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("neo-memory.service", () => {
	const unit = read("units/neo-memory.service");

	test("has no network, no core dumps, a memory limit and a low weight", () => {
		const want: Record<string, string> = {
			User: "neo",
			UMask: "0077",
			LimitCORE: "0",
			PrivateNetwork: "yes",
			RestrictAddressFamilies: "AF_UNIX",
			MemoryHigh: "1536M",
			MemoryMax: "2G",
			MemorySwapMax: "0",
			OOMScoreAdjust: "500",
			CPUWeight: "20",
			IOWeight: "20",
			Nice: "10",
			TasksMax: "64",
			PrivatePIDs: "yes",
			ProtectProc: "invisible",
			StartLimitIntervalSec: "0",
		};
		for (const [key, value] of Object.entries(want))
			expect(directives(unit, key), key).toEqual([value]);
	});

	test("sees its index and its model and nothing else of neod's, no secret and no socket of the host", () => {
		expect(directives(unit, "TemporaryFileSystem")).toEqual([
			"/var/lib/neo:ro",
			"/run:ro",
		]);
		expect(directives(unit, "BindPaths")).toEqual([
			"/var/lib/neo/memory-index",
		]);
		expect(directives(unit, "BindReadOnlyPaths")).toEqual([
			"/var/lib/neo/memory-model",
		]);
		// neod's other folders, the bind mounts of a NAS share (Notes in clear), the shares themselves and all of /srv: the
		// stacks with their .env files, and with the state lock the volume, through which /var/lib/neo would be reached again
		const hidden = directives(unit, "InaccessiblePaths").join(" ");
		expect(hidden.split(" ").sort()).toEqual(
			[
				"-/etc/neo",
				"-/var/lib/neo-gateway",
				"-/var/lib/neo-caddy",
				"-/var/lib/neo-update",
				"-/var/lib/neonotesnas",
				"-/var/lib/neomemorynas",
				"-/mnt/neo",
				"-/srv",
			].sort(),
		);
		expect(directives(unit, "EnvironmentFile")).toEqual([]);
	});

	test("hides every folder that neod writes and the index does not need", () => {
		const hidden = directives(unit, "InaccessiblePaths")
			.concat(directives(unit, "TemporaryFileSystem"))
			.join(" ")
			.split(" ")
			.map((path) => path.replace(/^-/, "").replace(/:ro$/, ""));
		const covered = (path: string) =>
			hidden.some((at) => path === at || path.startsWith(`${at}/`));
		const written = directives(read("units/neo.service"), "ReadWritePaths")
			.join(" ")
			.split(" ")
			.map((path) => path.replace(/^-/, ""));
		expect(written.filter((path) => !covered(path))).toEqual([]);
	});

	test("is sandboxed like neo.service", () => {
		const neo = read("units/neo.service");
		for (const key of [
			"NoNewPrivileges",
			"ProtectSystem",
			"ProtectHome",
			"PrivateTmp",
			"PrivateDevices",
			"CapabilityBoundingSet",
			"RestrictNamespaces",
			"RestrictSUIDSGID",
			"SystemCallArchitectures",
			"SystemCallFilter",
			"SystemCallErrorNumber",
		])
			expect(directives(unit, key), key).toEqual(
				// capset is neod's own exception, for setpriv before Compose: the index starts no such program
				directives(neo, key).filter((value) => value !== "capset"),
			);
	});

	test("runs the index process of the release", () => {
		expect(directives(unit, "ExecStart")).toEqual([
			"/opt/neo/node/bin/node /opt/neo/current/app/dist/memory/index/main.js",
		]);
		expect(read("release/Dockerfile")).toContain(
			"test -f /out/neo/app/dist/memory/index/main.js",
		);
	});

	test("is named by no unit of neod: neod starts without it", () => {
		for (const file of readdirSync(join(INSTALL, "units")))
			if (!file.startsWith("neo-memory."))
				expect(read(`units/${file}`), file).not.toContain("neo-memory");
	});
});

describe("neo-memory.socket", () => {
	const unit = read("units/neo-memory.socket");

	test("is neo's alone", () => {
		const want: Record<string, string> = {
			ListenStream: "/run/neo-memory/index.sock",
			SocketUser: "neo",
			SocketGroup: "neo",
			SocketMode: "0600",
			Accept: "no",
			FlushPending: "yes",
			PollLimitIntervalSec: "10s",
			PollLimitBurst: "3",
			WantedBy: "sockets.target",
		};
		for (const [key, value] of Object.entries(want))
			expect(directives(unit, key), key).toEqual([value]);
	});

	test("is where neod looks for it", () => {
		const main = readFileSync(
			join(INSTALL, "../apps/server/src/main.ts"),
			"utf8",
		);
		expect(main).toContain(
			'NEO_MEMORY_SOCKET: z.string().default("/run/neo-memory/index.sock")',
		);
	});
});

/** A host in a folder: what the stage writes, and the commands it runs, in calls.log. */
function host(features = "home,memory") {
	const dir = mkdtempSync(join(root, "host-"));
	for (const sub of ["systemd", "state", "etc"]) mkdirSync(join(dir, sub));
	writeFileSync(join(dir, "etc/neo.env"), `NEO_FEATURES=${features}\n`);
	const run = (opts: { startFails?: boolean } = {}) => {
		const calls = join(dir, "calls.log");
		rmSync(calls, { force: true });
		const script = `
set -euo pipefail
. "$INSTALL/lib.sh"
HERE="$INSTALL"
NEO_SYSTEMD_DIR='${dir}/systemd'
NEO_STATE='${dir}/state'
NEO_ENV_FILE='${dir}/etc/neo.env'
NEO_USER="$(id -un)"
# the real install, without the owners only root can give
install() {
	local -a args=()
	while [ $# -gt 0 ]; do
		case "$1" in -o | -g) shift 2 ;; *) args+=("$1"); shift ;; esac
	done
	command install "\${args[@]}"
}
systemctl() {
	echo "systemctl $*" >>'${calls}'
	${opts.startFails ? '[ "$1" != start ] || return 1' : ":"}
}
. "$INSTALL/stages/81-memory.sh"
echo STAGE_DONE
`;
		const r = spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: { ...process.env, INSTALL },
		});
		return {
			status: r.status,
			out: r.stdout,
			err: r.stderr,
			calls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
		};
	};
	return { dir, run };
}

describe("stage 81", () => {
	const installed = (dir: string) => readdirSync(join(dir, "systemd")).sort();

	test("with the feature on: the folders, both units, and the socket listening", () => {
		const { dir, run } = host();
		const r = run();
		expect(r.status, r.err).toBe(0);
		expect(installed(dir)).toEqual([...UNITS].sort());
		for (const unit of UNITS)
			expect(readFileSync(join(dir, "systemd", unit), "utf8")).toBe(
				read(`units/${unit}`),
			);
		expect(existsSync(join(dir, "state/memory-index"))).toBe(true);
		expect(existsSync(join(dir, "state/memory-model"))).toBe(true);
		expect(r.calls).toContain("systemctl daemon-reload");
		expect(r.calls).toContain("systemctl enable --quiet neo-memory.socket");
		expect(r.calls).toContain("systemctl start neo-memory.socket");
	});

	test("is safe to run twice: nothing is written again, and the process of the old release is stopped", () => {
		const { run } = host();
		expect(run().status).toBe(0);
		const r = run();
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("memory: no change");
		expect(r.calls).not.toContain("daemon-reload");
		expect(r.calls).toContain(
			"systemctl stop neo-memory.socket neo-memory.service",
		);
	});

	test("goes on when the socket does not start, and says so", () => {
		const { run } = host();
		const r = run({ startFails: true });
		expect(r.status, r.err).toBe(0);
		expect(r.err).toContain("neo-memory.socket did not start");
		expect(r.out).toContain("STAGE_DONE");
	});

	test.each(["home", "home,memory"])(
		"enables the socket with NEO_FEATURES=%s: switching Memory on needs nothing on the host",
		(features) => {
			const { dir, run } = host(features);
			const r = run();
			expect(r.status, r.err).toBe(0);
			expect(installed(dir)).toEqual([...UNITS].sort());
			expect(r.calls).toContain("systemctl enable --quiet neo-memory.socket");
			expect(r.calls).toContain("systemctl start neo-memory.socket");
			expect(r.calls).not.toContain("disable");
		},
	);

	test("does not follow a link that stands where a folder belongs", () => {
		const { dir, run } = host();
		const target = join(dir, "elsewhere");
		mkdirSync(target, { mode: 0o755 });
		symlinkSync(target, join(dir, "state/memory-index"));
		const r = run();
		expect(r.status, r.err).toBe(0);
		expect(r.err).toContain("is a link and is left alone");
		expect(readdirSync(target)).toEqual([]);
	});

	test("a worker does not run it", () => {
		const r = spawnSync(
			"bash",
			[
				"-c",
				'. "$INSTALL/lib.sh"; neo_is_worker() { return 0; }; neo_stage_runs 81-memory.sh',
			],
			{ encoding: "utf8", env: { ...process.env, INSTALL } },
		);
		expect(r.status).toBe(1);
	});
});

describe("the rest of the installer", () => {
	test("has both units in units.list, the service started by the socket only", () => {
		const list = read("state-lock/units.list").split("\n");
		expect(list).toContain("neo-memory.socket");
		expect(list).toContain("neo-memory.service ondemand");
	});

	test("makes the folder a restore fills, so that it is not left to root (stage 20)", () => {
		expect(read("stages/20-user-dirs.sh")).toContain(
			'install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_STATE/memory-restored"',
		);
	});

	test("stops the process when a release is rolled back", () => {
		expect(read("update/rollback.sh")).toContain(
			"systemctl stop neo-memory.service",
		);
	});

	test("uninstall removes both units", () => {
		const text = read("uninstall.sh");
		const start = text.indexOf("# Memory's search index (stage 81)");
		const end = text.indexOf("# neo-helper holds no state");
		expect(start).toBeGreaterThan(0);
		const dir = mkdtempSync(join(root, "uninstall-"));
		for (const unit of UNITS) writeFileSync(join(dir, unit), "x");
		const r = spawnSync(
			"bash",
			[
				"-c",
				`set -euo pipefail; NEO_SYSTEMD_DIR='${dir}'; log() { :; }; systemctl() { echo "systemctl $*"; }\n${text.slice(start, end)}`,
			],
			{ encoding: "utf8" },
		);
		expect(r.status, r.stderr).toBe(0);
		expect(readdirSync(dir)).toEqual([]);
		expect(r.stdout).toContain("systemctl disable --now neo-memory.socket");
		expect(r.stdout).toContain("systemctl stop neo-memory.service");
	});
});

/** The function `name` of verify.sh, as it stands there. */
function verifyFunction(name: string) {
	const text = read("verify.sh");
	const start = text.indexOf(`\n${name}() {\n`);
	expect(start, name).toBeGreaterThan(0);
	return text.slice(start, text.indexOf("\n}\n", start) + 3);
}

describe("verify.sh", () => {
	/** Runs memory_index_answers_neo against a socket that answers as the index process does. */
	async function answers(ok: boolean) {
		const dir = mkdtempSync(join(root, "verify-"));
		mkdirSync(join(dir, "node/bin"), { recursive: true });
		symlinkSync(process.execPath, join(dir, "node/bin/node"));
		const asked: unknown[] = [];
		const server = createServer((socket) =>
			serveConnection(socket, async (request) => {
				asked.push(request);
				return ok
					? {
							ok: true,
							model: "missing",
							pid: 1,
							counts: { pieces: 0, meaning: 0, unembedded: 0 },
						}
					: { ok: false, code: "failed" };
			}),
		);
		await new Promise<void>((done) =>
			server.listen(join(dir, "index.sock"), done),
		);
		const script = `
NEO_USER=neo; NEO_OPT='${dir}'; NEO_MEMORY_RUN='${dir}'
setsid() { shift; "$@"; }
runuser() { while [ "$1" != -- ]; do shift; done; shift; "$@"; }
${verifyFunction("memory_index_answers_neo")}
memory_index_answers_neo`;
		const status = await new Promise<number | null>((done) =>
			spawn("bash", ["-c", script]).on("close", done),
		);
		server.close();
		return { status, asked };
	}

	test("asks the index one request that loads no model, and takes a good answer only", async () => {
		const good = await answers(true);
		expect(good.status).toBe(0);
		expect(good.asked).toEqual([{ op: "progress", to: "live" }]);
		expect((await answers(false)).status).toBe(1);
	});

	test("asks the index only with the feature on, so that a check starts nothing otherwise", () => {
		const text = read("verify.sh");
		expect(text).toMatch(
			/if neo_feature_on memory; then\n\tmemory_warn "the neo user gets an answer from the search index"/,
		);
	});

	test("reads a quoted NEO_FEATURES with blanks, as systemd does, and takes no other name for the feature", () => {
		const dir = mkdtempSync(join(root, "feature-"));
		const on = (value: string) => {
			writeFileSync(join(dir, "neo.env"), `NEO_FEATURES=${value}\n`);
			return (
				spawnSync(
					"bash",
					[
						"-c",
						`. "$INSTALL/lib.sh"; NEO_ENV_FILE='${dir}/neo.env'; neo_feature_on memory`,
					],
					{ env: { ...process.env, INSTALL } },
				).status === 0
			);
		};
		expect(on('"home, memory"')).toBe(true);
		expect(on("home,machines.memory-snapshots")).toBe(false);
	});

	test("only warns about a search that does not work", () => {
		const text = read("verify.sh");
		const block = text.slice(
			text.indexOf("# Memory's search index (stage 81)"),
			text.indexOf("# The power button (stage 61): logind"),
		);
		expect(block).toContain("memory_warn");
		expect(block).not.toMatch(/^\s*check /m);
		expect(block).not.toMatch(/^\s*fail /m);
	});
});
