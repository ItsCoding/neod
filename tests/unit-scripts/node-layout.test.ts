import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// Node 26 is the first Node major the update path meets. The Node belongs to the release: every Node version stays in
// /opt/neo/node-<version>, each release folder has a link `node` to the one it was installed with, and /opt/neo/node is the fixed
// link current/node, so every switch of `current` (stage 40, rollback.sh, the rollback.sh an older install left behind) is the
// switch of the Node too. Stage 30 (unpacks the Node, migrates the plain folder of an earlier install), neo_link_release_node and
// neo_prune_nodes of lib.sh (stage 40's pieces) and rollback.sh run here against a temporary /opt/neo with a stand-in Node.
// Stage 40 itself needs GNU stat/find/chown and runs in the dev-target drill (.superpowers/sdd/node26/probe/drill.sh).
const install = join(import.meta.dirname, "..", "..", "install");
const OLD_NODE = "v24.17.0";
const NEW_NODE = "v26.15.0";
const OLD_RELEASE = "0.0.0-old0001";
const OLDER_RELEASE = "0.0.0-old0000";
const NEW_RELEASE = "0.0.0-new0002";
const RUN = "0123456789abcdef";

let dir = "";
const p = (name: string) => join(dir, name);
const uid = String(process.getuid?.() ?? 0);

function script(bin: string, name: string, body: string) {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

/** A Node folder that answers --version, the way the tarball's `bin/node` does. */
function nodeFolder(path: string, version: string) {
	mkdirSync(join(path, "bin"), { recursive: true });
	script(join(path, "bin"), "node", `echo ${version}`);
}

/** The release's Node tarball: node-<version>-linux-x64/bin/node. */
function tarball(version: string, reports = version) {
	const folder = `node-${version}-linux-x64`;
	const src = p(`tarball-src-${version}-${reports}`);
	nodeFolder(join(src, folder), reports);
	const file = p(`release/node/${folder}.tar.xz`);
	mkdirSync(p("release/node"), { recursive: true });
	const r = spawnSync("tar", ["-cJf", file, "-C", src, folder], {
		encoding: "utf8",
	});
	expect(r.status, r.stderr).toBe(0);
	return file;
}

function bin() {
	const b = p("bin");
	mkdirSync(b);
	// GNU tools the stages call: `sha256sum --check` (the checksum is not what is tested here) and `mv -T`
	script(b, "sha256sum", "exit 0");
	script(
		b,
		"mv",
		'args=(); t=0; for a in "$@"; do if [ "$a" = -T ]; then t=1; else args+=("$a"); fi; done\nif [ "$t" = 1 ]; then dest="${args[${#args[@]}-1]}"; [ -L "$dest" ] && rm -f "$dest"; fi\nexec /bin/mv "${args[@]}"',
	);
	return b;
}

/** What `/opt/neo/node/bin/node --version` says: the Node that runs when a unit starts now. */
function nodeInUse() {
	const r = spawnSync(p("opt/node/bin/node"), ["--version"], {
		encoding: "utf8",
	});
	return r.status === 0 ? r.stdout.trim() : `(does not run: ${r.status})`;
}

/** `libatomic`: what ldd says of the new Node ("present" says nothing; "missing" until apt-get installed libatomic1). */
function stage30(
	version: string,
	libatomic: "present" | "missing" | "missing-apt-fails" = "present",
	tar = tarball(version),
) {
	if (libatomic !== "present") {
		script(
			p("bin"),
			"ldd",
			`[ -e '${p("apt-installed")}' ] || echo "	libatomic.so.1 => not found"`,
		);
		script(
			p("bin"),
			"apt-get",
			`echo "apt-get $*" >> '${p("apt-calls")}'\n${libatomic === "missing" ? `: > '${p("apt-installed")}'` : "exit 100"}`,
		);
	}
	return spawnSync(
		"bash",
		[
			"-c",
			[
				`. '${join(install, "lib.sh")}'`,
				"set -eu",
				'die() { echo "DIE: $*" >&2; exit 99; }',
				'log() { echo "LOG: $*"; }',
				'warn() { echo "WARN: $*" >&2; }',
				`NEO_OPT='${p("opt")}'`,
				`RELEASE_SRC='${p("release")}'`,
				`NODE_TARBALL='${tar}'`,
				`NODE_VERSION='${version}'`,
				"NEO_RESTART=0",
				`. '${join(install, "stages", "30-node.sh")}'`,
				'echo "RESTART=$NEO_RESTART"',
			].join("\n"),
		],
		{
			encoding: "utf8",
			env: { ...process.env, PATH: `${p("bin")}:${process.env.PATH}` },
		},
	);
}

/** A release folder; `node` is the Node folder its link names (null: no link), the folder is made unless `missing`. */
function release(
	name: string,
	node: string | null,
	{ missing = false }: { missing?: boolean } = {},
) {
	mkdirSync(p(`opt/releases/${name}`), { recursive: true });
	chmodSync(p(`opt/releases/${name}`), 0o755);
	if (!node) return;
	if (!missing && !existsSync(p(`opt/node-${node}`)))
		nodeFolder(p(`opt/node-${node}`), node);
	symlinkSync(`../../node-${node}`, p(`opt/releases/${name}/node`));
}

const current = (name: string) =>
	symlinkSync(`releases/${name}`, p("opt/current"));

/** An /opt/neo as main left it: a plain folder at /opt/neo/node, two kept releases without a Node link, one of them current. */
function legacyHost() {
	nodeFolder(p("opt/node"), OLD_NODE);
	release(OLDER_RELEASE, null);
	release(OLD_RELEASE, null);
	current(OLD_RELEASE);
}

/** What stage 40 leaves after an update to NEW_RELEASE (the migration done first): the new release has the new Node. */
function updatedHost() {
	legacyHost();
	expect(stage30(NEW_NODE).status).toBe(0);
	release(NEW_RELEASE, NEW_NODE);
	rmSync(p("opt/current"));
	current(NEW_RELEASE);
}

function bash(code: string) {
	return spawnSync("bash", ["-c", `. '${join(install, "lib.sh")}'\n${code}`], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${p("bin")}:${process.env.PATH}` },
	});
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-node-layout-"));
	mkdirSync(p("opt"), { recursive: true });
	bin();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("stage 30", () => {
	test("a new host: the Node is unpacked to node-<version>; nothing is linked yet (there is no release), nothing restarts", () => {
		const r = stage30(NEW_NODE);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(existsSync(p(`opt/node-${NEW_NODE}/bin/node`))).toBe(true);
		expect(existsSync(p("opt/node"))).toBe(false);
		expect(r.stdout).toContain("RESTART=0");
	});

	test("a host with the plain folder: it becomes node-<its version>, every kept release links to it, /opt/neo/node follows current", () => {
		legacyHost();
		const r = stage30(NEW_NODE);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(existsSync(p(`opt/node-${OLD_NODE}/bin/node`))).toBe(true);
		for (const rel of [OLD_RELEASE, OLDER_RELEASE])
			expect(readlinkSync(p(`opt/releases/${rel}/node`))).toBe(
				`../../node-${OLD_NODE}`,
			);
		expect(readlinkSync(p("opt/node"))).toBe("current/node");
		expect(nodeInUse()).toBe(OLD_NODE);
		expect(existsSync(p(`opt/node-${NEW_NODE}/bin/node`))).toBe(true);
		expect(r.stdout).toContain("RESTART=0");
	});

	test("stage 40 dies before the swap: the release in use stays on the old Node (the new one is only unpacked)", () => {
		legacyHost();
		expect(stage30(NEW_NODE).status).toBe(0);
		// nothing of stage 40 ran: neo started again by run.sh finds `current` = the old release
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD_RELEASE}`);
		expect(nodeInUse()).toBe(OLD_NODE);
		expect(readlinkSync(p(`opt/releases/${OLD_RELEASE}/node`))).toBe(
			`../../node-${OLD_NODE}`,
		);
	});

	test("the same Node again: nothing changes", () => {
		legacyHost();
		expect(stage30(NEW_NODE).status).toBe(0);
		writeFileSync(p(`opt/node-${NEW_NODE}/marker`), "kept");
		const r = stage30(NEW_NODE);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("already unpacked");
		expect(readFileSync(p(`opt/node-${NEW_NODE}/marker`), "utf8")).toBe("kept");
		expect(nodeInUse()).toBe(OLD_NODE);
		expect(readlinkSync(p("opt/node"))).toBe("current/node");
	});

	test("a migration that was cut off after the rename is finished by the next run", () => {
		legacyHost();
		expect(stage30(NEW_NODE).status).toBe(0);
		// power cut between the rename and the last link
		rmSync(p("opt/node"));
		expect(existsSync(p("opt/node"))).toBe(false);
		const r = stage30(NEW_NODE);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/node"))).toBe("current/node");
		expect(nodeInUse()).toBe(OLD_NODE);
	});

	test("a release that already has a Node link keeps it when the plain folder is migrated", () => {
		legacyHost();
		release("0.0.0-linked", "v22.1.0");
		expect(stage30(NEW_NODE).status).toBe(0);
		expect(readlinkSync(p("opt/releases/0.0.0-linked/node"))).toBe(
			"../../node-v22.1.0",
		);
	});

	test("an older installer left a plain folder next to the Node folder of the same version: the folder goes, nothing stops", () => {
		legacyHost();
		nodeFolder(p(`opt/node-${OLD_NODE}`), OLD_NODE);
		writeFileSync(p(`opt/node-${OLD_NODE}/marker`), "kept");
		const r = stage30(NEW_NODE);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/node"))).toBe("current/node");
		expect(readFileSync(p(`opt/node-${OLD_NODE}/marker`), "utf8")).toBe("kept");
		expect(nodeInUse()).toBe(OLD_NODE);
	});

	test("a plain folder next to a Node folder of another version stops the installer and changes nothing", () => {
		legacyHost();
		nodeFolder(p(`opt/node-${OLD_NODE}`), "v24.0.1");
		const r = stage30(NEW_NODE);
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("move one of them away");
		expect(lstatSync(p("opt/node")).isDirectory()).toBe(true);
		expect(existsSync(p(`opt/releases/${OLD_RELEASE}/node`))).toBe(false);
	});

	test("a Node that does not report the tarball's version stops the installer and changes nothing", () => {
		legacyHost();
		const r = stage30(NEW_NODE, "present", tarball(NEW_NODE, "v26.0.1"));
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("does not report");
		expect(nodeInUse()).toBe(OLD_NODE);
		expect(existsSync(p(`opt/node-${NEW_NODE}`))).toBe(false);
	});

	test("a Node folder that is in use is not deleted before its replacement has been checked", () => {
		legacyHost();
		expect(stage30(NEW_NODE).status).toBe(0);
		// the unpacked folder is damaged (does not run) and the tarball is wrong, too
		script(p(`opt/node-${NEW_NODE}/bin`), "node", "exit 1");
		const r = stage30(NEW_NODE, "present", tarball(NEW_NODE, "v26.0.1"));
		expect(r.status).toBe(99);
		expect(existsSync(p(`opt/node-${NEW_NODE}/bin/node`))).toBe(true);
	});
});

describe("stage 30 and libatomic1", () => {
	const aptCalls = () =>
		existsSync(p("apt-calls")) ? readFileSync(p("apt-calls"), "utf8") : "";

	test("a Node that links libatomic.so.1 on a host without it: libatomic1 is installed before the Node is used", () => {
		const r = stage30(NEW_NODE, "missing");
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(aptCalls()).toContain(
			"apt-get install -y -qq --no-install-recommends libatomic1",
		);
		expect(existsSync(p(`opt/node-${NEW_NODE}/bin/node`))).toBe(true);
	});

	test("a host that has libatomic.so.1 does not run apt-get", () => {
		expect(stage30(NEW_NODE).status).toBe(0);
		expect(aptCalls()).toBe("");
	});

	test("libatomic1 that cannot be installed stops the installer; the Node in use is untouched", () => {
		legacyHost();
		const r = stage30(NEW_NODE, "missing-apt-fails");
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("libatomic1 could not be installed");
		expect(nodeInUse()).toBe(OLD_NODE);
		expect(existsSync(p(`opt/node-${NEW_NODE}`))).toBe(false);
	});
});

describe("neo_link_release_node", () => {
	test("makes <release>/node a relative link to the Node folder, and replaces one that is there", () => {
		nodeFolder(p(`opt/node-${OLD_NODE}`), OLD_NODE);
		nodeFolder(p(`opt/node-${NEW_NODE}`), NEW_NODE);
		release(NEW_RELEASE, null);
		const code = (node: string) =>
			`neo_link_release_node '${p(`opt/releases/${NEW_RELEASE}`)}' node-${node}`;
		expect(bash(code(OLD_NODE)).status).toBe(0);
		expect(readlinkSync(p(`opt/releases/${NEW_RELEASE}/node`))).toBe(
			`../../node-${OLD_NODE}`,
		);
		expect(bash(code(NEW_NODE)).status).toBe(0);
		expect(readlinkSync(p(`opt/releases/${NEW_RELEASE}/node`))).toBe(
			`../../node-${NEW_NODE}`,
		);
		expect(existsSync(p(`opt/releases/${NEW_RELEASE}/node/bin/node`))).toBe(
			true,
		);
	});
});

describe("neo_prune_nodes", () => {
	const prune = () => {
		const r = bash(`NEO_OPT='${p("opt")}'; neo_prune_nodes`);
		expect(r.status, r.stderr).toBe(0);
	};

	test("keeps the Node of every kept release (current's too), removes the rest and leftovers", () => {
		for (const v of ["v22.1.0", OLD_NODE, NEW_NODE, "v25.0.0"])
			nodeFolder(p(`opt/node-${v}`), v);
		nodeFolder(p(`opt/node-${NEW_NODE}.new`), NEW_NODE);
		release(OLD_RELEASE, OLD_NODE);
		release(NEW_RELEASE, NEW_NODE);
		current(NEW_RELEASE);
		symlinkSync("current/node", p("opt/node"));
		prune();
		expect(existsSync(p("opt/node-v22.1.0"))).toBe(false);
		expect(existsSync(p("opt/node-v25.0.0"))).toBe(false);
		expect(existsSync(p(`opt/node-${NEW_NODE}.new`))).toBe(false);
		expect(existsSync(p(`opt/node-${OLD_NODE}`))).toBe(true);
		expect(existsSync(p(`opt/node-${NEW_NODE}`))).toBe(true);
		expect(nodeInUse()).toBe(NEW_NODE);
	});

	test("a Node that a pruned release linked to goes with it", () => {
		for (const v of [OLD_NODE, NEW_NODE]) nodeFolder(p(`opt/node-${v}`), v);
		release(NEW_RELEASE, NEW_NODE);
		current(NEW_RELEASE);
		symlinkSync("current/node", p("opt/node"));
		prune();
		expect(existsSync(p(`opt/node-${OLD_NODE}`))).toBe(false);
		expect(existsSync(p(`opt/node-${NEW_NODE}`))).toBe(true);
	});

	test("a Node that is shared by two kept releases stays; the one after a migration (the old Node) stays with the old releases", () => {
		legacyHost();
		expect(stage30(NEW_NODE).status).toBe(0);
		release(NEW_RELEASE, NEW_NODE);
		prune();
		expect(existsSync(p(`opt/node-${OLD_NODE}/bin/node`))).toBe(true);
		expect(existsSync(p(`opt/node-${NEW_NODE}/bin/node`))).toBe(true);
	});

	test("the first update on a migrated host: the old releases are pruned, so is their Node", () => {
		legacyHost();
		expect(stage30(NEW_NODE).status).toBe(0);
		release(NEW_RELEASE, NEW_NODE);
		rmSync(p(`opt/releases/${OLD_RELEASE}`), { recursive: true });
		rmSync(p(`opt/releases/${OLDER_RELEASE}`), { recursive: true });
		rmSync(p("opt/current"));
		current(NEW_RELEASE);
		prune();
		expect(existsSync(p(`opt/node-${OLD_NODE}`))).toBe(false);
		expect(nodeInUse()).toBe(NEW_NODE);
	});
});

describe("rollback", () => {
	function run(releaseName = OLD_RELEASE) {
		const b = p("bin");
		// every call says which Node `/opt/neo/node` resolves to at that moment
		script(
			b,
			"systemctl",
			`echo "systemctl $* [node $('${p("opt/node/bin/node")}' --version 2>&1)]" >> '${p("calls")}'; exit 0`,
		);
		script(b, "curl", "exit 0");
		script(b, "sleep", "exit 0");
		for (const name of ["root", "state/backups", "systemd"])
			mkdirSync(p(name), { recursive: true });
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_BIND=127.0.0.1\n");
		writeFileSync(p("test-only"), "neo-update-test-only\n");
		return spawnSync(
			"bash",
			[join(install, "update", "rollback.sh"), RUN, releaseName, "no-db"],
			{
				encoding: "utf8",
				env: {
					PATH: `${b}:/usr/bin:/bin:/usr/sbin:/sbin`,
					HOME: dir,
					NEO_UPDATE_TEST_MARKER: p("test-only"),
					NEO_UPDATE_ROOT: p("root"),
					NEO_UPDATE_OPT: p("opt"),
					NEO_UPDATE_STATE: p("state"),
					NEO_UPDATE_ENV: p("neo.env"),
					NEO_UPDATE_SYSTEMD: p("systemd"),
					NEO_UPDATE_ROOT_UID: uid,
				},
			},
		);
	}
	const calls = () => readFileSync(p("calls"), "utf8").trim().split("\n");

	test("flipping `current` is the Node switch: the old release is on the old Node while neod starts, the new one was on the new Node while it stopped", () => {
		updatedHost();
		expect(nodeInUse()).toBe(NEW_NODE);
		const r = run();
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD_RELEASE}`);
		expect(nodeInUse()).toBe(OLD_NODE);
		expect(calls()).toContain(`systemctl stop neo.service [node ${NEW_NODE}]`);
		expect(calls()).toContain(`systemctl start neo.service [node ${OLD_NODE}]`);
	});

	test("restarts neo-power.service with the rest of what neo.service stopped", () => {
		updatedHost();
		const r = run();
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(
			calls().some(
				(c) =>
					c.startsWith("systemctl start --no-block") &&
					c.includes("neo-power.service") &&
					c.includes("neo-drop-files.service") &&
					c.includes("neo-drop-public.socket"),
			),
		).toBe(true);
	});

	test("an update that failed in stages 50 to 77 is rolled back by the rollback.sh main installed, which only moves `current`: still Node 24", () => {
		updatedHost();
		// main's rollback.sh, without the checks: stop, flip `current`, start
		const r = spawnSync(
			"bash",
			[
				"-c",
				`ln -sfn 'releases/${OLD_RELEASE}' '${p("opt/current.new")}' && mv -T '${p("opt/current.new")}' '${p("opt/current")}'`,
			],
			{
				encoding: "utf8",
				env: { ...process.env, PATH: `${p("bin")}:${process.env.PATH}` },
			},
		);
		expect(r.status, r.stderr).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD_RELEASE}`);
		expect(nodeInUse()).toBe(OLD_NODE);
	});

	test("a rollback to a release migrated from main (it had no Node link) lands on the old Node", () => {
		updatedHost();
		const r = run(OLDER_RELEASE);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(nodeInUse()).toBe(OLD_NODE);
	});

	test("a release with no Node link is refused before neod is stopped", () => {
		updatedHost();
		rmSync(p(`opt/releases/${OLD_RELEASE}/node`));
		const r = run();
		expect(r.status).toBe(3);
		expect(r.stdout).toContain("nothing was changed");
		expect(existsSync(p("calls"))).toBe(false);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW_RELEASE}`);
		expect(nodeInUse()).toBe(NEW_NODE);
	});

	test("a release whose Node folder is gone is refused before neod is stopped", () => {
		updatedHost();
		rmSync(p(`opt/node-${OLD_NODE}`), { recursive: true });
		const r = run();
		expect(r.status).toBe(3);
		expect(existsSync(p("calls"))).toBe(false);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW_RELEASE}`);
	});
});
