import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DiskCounters } from "../../packages/shared/src/disk-use.js";
import { container, ok, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import { sleep, waitFor } from "./vm-api.js";

// The counting of disk use on the dev target: the reader that both boxes use answers there for the account of neod and of the
// agent (no root), and a service that writes 50 MB shows them in its cgroup where the container's cgroups count I/O at all. The
// installed neo.service, inside its sandbox, stores its first look.
// The target shares the runner's cgroup tree (`--cgroupns=host`), so its systemd and every service of it hang below the
// container's own cgroup, where the reader does not look: on a server `system.slice` is at the top. For the service the reader
// is given a root in which the container's cgroup is that top.
// NOT covered here (servers only): LVM, dm-crypt, SATA and NVMe drives, Docker's and libvirt's cgroups on real hardware.

const remote = `/var/tmp/neo-disk-counters-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const APP = "/opt/neo/current/app";
const UNIT = "neo-disktest";
const FILE = "/var/tmp/neo-disktest.bin";
const MIB = 2 ** 20;

/** Puts a script into the target and gives what it prints, run by neod's own node as `user`. */
function script(
	host: NeoHost,
	name: string,
	code: string,
	user: string,
	...args: string[]
) {
	const local = join(host.work, name);
	writeFileSync(local, code);
	execFileSync("docker", ["cp", local, `${container}:${remote}/${name}`]);
	const r = run([NODE, `${remote}/${name}`, ...args], user);
	if (r.status !== 0) throw new Error(`${name} failed: ${r.err}`);
	return r.out;
}

const LOOK = `import { readDiskCounters } from "${APP}/node_modules/@neo/host/dist/real/disk-counters.js";
console.log(JSON.stringify(await readDiskCounters(process.argv[2])));`;

const STORED = `import { createRequire } from "node:module";
const Database = createRequire("${APP}/dist/main.js")("better-sqlite3");
const db = new Database("/var/lib/neo/neo.db", { readonly: true });
console.log(JSON.stringify(db.prepare("select box, boot_id as bootId from disk_count_state").all()));`;

describe.skipIf(skipRealHost)("disk counters on the dev target", () => {
	let host: NeoHost;

	const look = (root = "/") =>
		DiskCounters.parse(JSON.parse(script(host, "look.mjs", LOOK, "neo", root)));

	/** A root for the reader in which the cgroup that holds the target's `system.slice` is the top, found by a service of it. */
	const ownRoot = (unit: string) => {
		const pid = ok([
			"systemctl",
			"show",
			"--property=MainPID",
			"--value",
			`${unit}.service`,
		]).trim();
		const group =
			ok(["cat", `/proc/${pid}/cgroup`])
				.trim()
				.split("::")[1] ?? "";
		const tail = `/system.slice/${unit}.service`;
		expect(group.endsWith(tail), group).toBe(true);
		const root = `${remote}/root`;
		sh(
			`mkdir -p ${root}/sys/fs && ln -sfn /proc ${root}/proc && ln -sfn /sys/block ${root}/sys/block && ln -sfn '/sys/fs/cgroup${group.slice(0, -tail.length)}' ${root}/sys/fs/cgroup`,
		);
		return root;
	};

	beforeAll(async () => {
		host = await installNeo(remote, ["home"]);
		sh(`chmod 0755 ${remote}`);
	}, 900_000);

	afterAll(() => {
		if (!host) return;
		run(["systemctl", "stop", `${UNIT}.service`]);
		run(["rm", "-f", FILE]);
		removeNeoHost(host);
	}, 300_000);

	it("answers for the unprivileged account, with drives and cgroups", () => {
		const first = look();
		expect(first.bootId).toBe(sh("cat /proc/sys/kernel/random/boot_id").trim());
		expect(first.uptimeMs).toBeGreaterThan(0);
		expect(first.disks.length).toBeGreaterThan(0);
		expect(first.groups.map((g) => g.path)).toContain("system.slice");
		expect(first.truncated).toBe(false);
	});

	it("shows what a service wrote, or says that its cgroup counts no I/O", async () => {
		ok([
			"systemd-run",
			`--unit=${UNIT}`,
			"--property=IOAccounting=yes",
			"sh",
			"-c",
			`dd if=/dev/urandom of=${FILE} bs=1M count=50 conv=fsync && sync && touch ${FILE}.done && sleep 600`,
		]);
		await waitFor(
			"the service to write its file",
			() => run(["test", "-e", `${FILE}.done`]).status === 0,
			120_000,
		);
		await sleep(2000);
		const groups = look(ownRoot(UNIT)).groups;
		const found = groups.find((g) => g.path === `system.slice/${UNIT}.service`);
		expect(found, groups.map((g) => g.path).join(" ")).toBeDefined();
		if (found?.io === null) {
			console.log(
				"the dev target's system.slice has no io controller: io is null, and nothing per service can be checked here",
			);
			return;
		}
		const written = (found?.io ?? []).reduce(
			(sum, line) => sum + line.writeBytes,
			0,
		);
		expect(written, JSON.stringify(found?.io)).toBeGreaterThanOrEqual(45 * MIB);
		run(["rm", "-f", `${FILE}.done`]);
	});

	it("is read by the running neo.service, which stores its first look", async () => {
		const boot = sh("cat /proc/sys/kernel/random/boot_id").trim();
		let rows = "[]";
		await waitFor(
			"neod's first look to be stored",
			() => {
				rows = script(host, "stored.mjs", STORED, "root").trim();
				return rows !== "[]";
			},
			120_000,
		);
		expect(JSON.parse(rows)).toEqual([{ box: "local", bootId: boot }]);
	});
});
