import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHelperMountContract } from "../../packages/host/src/contract/helper.contract.js";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import {
	freezeNfsServer,
	NFS_EXPORT,
	nfsAvailable,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";

// NFS mounts as systemd units (4.2a) on the dev target, installed by the real installer: the stage, the units the
// helper writes, what the kernel mounts from them and what a hung server does. The server is a second dev-target
// container (nfs-server.ts). The cases that need an NFS client and server in the Docker kernel skip with the reason
// recorded when it has none; the unit, permission and refusal cases always run.
const remote = `/var/tmp/neo-nas-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const UNITS = "/etc/systemd/system";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;

const relayAs = (user: string) => (): Duplex => {
	const child = spawn(
		"docker",
		["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	stream.on("close", () => child.kill());
	return stream;
};
const helperAs = (user: string, timeoutMs = 120_000): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs });

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`nas-mount: NFS cases skipped: ${skipNfs}`);

/** Runs the stage the way install.sh sources it. */
const stage = (noNas: boolean) =>
	run([
		"bash",
		"-c",
		`set -euo pipefail; HERE=${remote}/neo/install; NO_NAS=${noNas ? 1 : 0}; . $HERE/lib.sh; . $HERE/stages/68-nas.sh`,
	]);

const cleanShares = () =>
	sh(
		`for n in nas ro v41 ctcontract ctforeign; do systemctl disable --now mnt-neo-$n.automount mnt-neo-$n.mount 2>/dev/null || true; umount -l /mnt/neo/$n 2>/dev/null || true; rm -f ${UNITS}/mnt-neo-$n.mount ${UNITS}/mnt-neo-$n.automount; rmdir /mnt/neo/$n 2>/dev/null || true; done; systemctl daemon-reload; true`,
	);

const spec = (name: string, server: string, over: object = {}) => ({
	name,
	server,
	export: NFS_EXPORT,
	version: "3" as const,
	readOnly: false,
	...over,
});

describe.skipIf(skipRealHost)("nfs mounts on the dev target", () => {
	let work = "";
	let server = "";
	const neo = helperAs("neo");

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-nas-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		// A real host has a shared root mount (systemd makes it so), which is how a mount that systemd makes later shows up
		// inside the helper's sandbox. The Docker root is private, so the dev target is made like a host first.
		sh("mount --make-rshared /");
		const result = install(remote);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
		if (!skipNfs) server = startNfsServer().address;
	}, 25 * 60_000);

	afterAll(() => {
		thawNfsServer();
		cleanShares();
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 180_000);

	// ---- the stage ----

	it("--no-nas installs nothing; the stage then installs nfs-common and /mnt/neo, and a second run changes nothing", () => {
		sh(
			"DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq nfs-common >/dev/null 2>&1 || true; rmdir /mnt/neo 2>/dev/null || true",
		);
		let r = stage(true);
		expect(r.status, r.err + r.out).toBe(0);
		expect(r.out).toContain("nas: skipped (--no-nas)");
		expect(run(["sh", "-c", "command -v mount.nfs"]).status).not.toBe(0);
		expect(run(["test", "-e", "/mnt/neo"]).status).not.toBe(0);
		r = stage(false);
		expect(r.status, r.err + r.out).toBe(0);
		expect(run(["sh", "-c", "command -v mount.nfs"]).status).toBe(0);
		expect(sh("stat -c '%a %U:%G' /mnt/neo").trim()).toBe("755 root:root");
		r = stage(false);
		expect(r.status, r.err + r.out).toBe(0);
		expect(r.out).toContain("nas: no change");
	}, 300_000);

	it("the helper unit may write the unit directory, /mnt/neo, /media/neo, the three libvirt firmware folders and the update, apt and hardware-check state folders, the second-box key folder, and nothing else", () => {
		const props = sh(
			"systemctl show neo-helper.service -p ReadWritePaths -p ProtectSystem -p CapabilityBoundingSet",
		);
		expect(props).toContain("ProtectSystem=strict");
		const line = /^ReadWritePaths=(.*)$/m.exec(props)?.[1] ?? "";
		// systemd keeps the "-" (optional) prefix in what it shows.
		const paths = line
			.split(" ")
			.filter(Boolean)
			.map((p) => p.replace(/^-/, ""))
			.sort();
		expect(paths).toEqual([
			"/etc/neo/ssh",
			"/etc/systemd/system",
			"/media/neo",
			"/mnt/neo",
			"/var/lib/libvirt/neo-firmware",
			"/var/lib/libvirt/qemu/nvram",
			"/var/lib/libvirt/swtpm",
			"/var/lib/neo-apt",
			"/var/lib/neo-hwcheck",
			"/var/lib/neo-update",
		]);
		// The four capabilities vm.firmware.write needs on top of the read one (4.3c), plus CAP_SYS_PTRACE for the holder
		// scan of a busy share in mount.stop (owner-approved), no more.
		const caps = (/^CapabilityBoundingSet=(.*)$/m.exec(props)?.[1] ?? "")
			.split(" ")
			.sort();
		expect(caps).toEqual([
			"cap_chown",
			"cap_dac_override",
			"cap_dac_read_search",
			"cap_fowner",
			"cap_sys_ptrace",
		]);
	});

	it("the sandbox still scores below 4.0 in systemd-analyze security", () => {
		const r = run([
			"systemd-analyze",
			"security",
			"neo-helper.service",
			"--no-pager",
		]);
		const match =
			/Overall exposure level for neo-helper\.service:\s+([0-9.]+)/.exec(r.out);
		expect(match, r.out + r.err).not.toBeNull();
		const score = Number(match?.[1]);
		console.log(`systemd-analyze security neo-helper.service (4.2a): ${score}`);
		expect(score).toBeLessThan(4.0);
	});

	// ---- the helper, no server needed ----

	runHelperMountContract(
		"real client, real helper on the dev target",
		() => ({ helper: neo, name: "ctcontract" }),
		120_000,
	);

	it("the unit files are root 0644 and carry the marker; the mount point is root 0755", async () => {
		await neo.call("mount.write", { spec: spec("ctforeign", "192.0.2.9") });
		try {
			for (const ext of ["mount", "automount"]) {
				const file = `${UNITS}/mnt-neo-ctforeign.${ext}`;
				expect(sh(`stat -c '%a %U:%G' ${file}`).trim()).toBe("644 root:root");
				expect(sh(`head -n 1 ${file}`).trim()).toBe("# written by neo-helper");
			}
			expect(sh("stat -c '%a %U:%G' /mnt/neo/ctforeign").trim()).toBe(
				"755 root:root",
			);
			expect(sh(`ls -A ${UNITS} | grep -c '^\\.mnt-neo' || true`).trim()).toBe(
				"0",
			);
			expect(
				sh("systemctl is-enabled mnt-neo-ctforeign.automount").trim(),
			).toBe("enabled");
			expect(sh("systemctl is-active mnt-neo-ctforeign.automount").trim()).toBe(
				"active",
			);
		} finally {
			await neo.call("mount.remove", { name: "ctforeign" });
		}
		expect(
			run(["test", "-e", `${UNITS}/mnt-neo-ctforeign.mount`]).status,
		).not.toBe(0);
	});

	it("a unit that neo did not write is not overwritten or removed by the helper", async () => {
		sh(
			`printf '[Mount]\\nWhat=mine:/x\\nWhere=/mnt/neo/ctforeign\\nType=nfs\\n' > ${UNITS}/mnt-neo-ctforeign.mount`,
		);
		try {
			await expect(
				neo.call("mount.write", { spec: spec("ctforeign", "192.0.2.9") }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				neo.call("mount.remove", { name: "ctforeign" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(sh(`cat ${UNITS}/mnt-neo-ctforeign.mount`)).toContain(
				"What=mine:/x",
			);
			// It is not in the helper's list either.
			expect(
				(await neo.call("mount.list", {})).some((s) => s.name === "ctforeign"),
			).toBe(false);
		} finally {
			sh(`rm -f ${UNITS}/mnt-neo-ctforeign.mount; systemctl daemon-reload`);
		}
	});

	it("a vers=4.1 share still renders as an nfs4 unit with its own options, and v3 carries proto=tcp,nolock", async () => {
		await neo.call("mount.write", {
			spec: spec("v41", "192.0.2.9", { version: "4.1", readOnly: true }),
		});
		try {
			const unit = sh(`cat ${UNITS}/mnt-neo-v41.mount`);
			expect(unit).toContain("Type=nfs4");
			expect(unit).toMatch(/Options=vers=4\.1,ro,hard,/);
			expect(unit).not.toContain("nolock");
			expect(
				(await neo.call("mount.list", {})).find((s) => s.name === "v41"),
			).toMatchObject({ version: "4.1", readOnly: true });
		} finally {
			await neo.call("mount.remove", { name: "v41" });
		}
	});

	it("neo is served; the login user and nobody cannot write or start a mount", async () => {
		for (const user of ["user", "nobody"])
			await expect(
				helperAs(user, 5000).call("mount.write", {
					spec: spec("ctforeign", "192.0.2.9"),
				}),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(
			run(["test", "-e", `${UNITS}/mnt-neo-ctforeign.mount`]).status,
		).not.toBe(0);
	});

	it("a refused mount (nothing listens there) fails fast with a message and leaves the unit failed, not the helper", async () => {
		await neo.call("mount.write", { spec: spec("ctforeign", "127.0.0.1") });
		try {
			const started = Date.now();
			await expect(
				neo.call("mount.start", { name: "ctforeign" }),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
			console.log(`refused mount answered in ${Date.now() - started} ms`);
			const status = await neo.call("mount.status", { name: "ctforeign" });
			expect(["failed", "unmounted"]).toContain(status.state);
			expect((await neo.call("helper.ping", {})).version).toBeTypeOf("string");
		} finally {
			await neo.call("mount.remove", { name: "ctforeign" }).catch(() => {});
		}
	}, 150_000);

	// ---- a real server ----

	describe.skipIf(skipNfs !== null)("against the NFS server container", () => {
		it("write + start mounts the export through the automount, and status reads its size", async () => {
			await neo.call("mount.write", { spec: spec("nas", server) });
			expect(sh("systemctl is-active mnt-neo-nas.automount").trim()).toBe(
				"active",
			);
			// set up and not used yet: it mounts on first use, and asking for its status mounts nothing
			expect(await neo.call("mount.status", { name: "nas" })).toMatchObject({
				state: "unmounted",
				onDemand: true,
			});
			expect(
				run(["findmnt", "-n", "-t", "nfs", "/mnt/neo/nas"]).status,
			).not.toBe(0);
			await neo.call("mount.start", { name: "nas" });
			const type = sh("findmnt -no FSTYPE /mnt/neo/nas").trim().split("\n");
			expect(type).toContain("nfs");
			const status = await neo.call("mount.status", { name: "nas" });
			expect(status).toMatchObject({ name: "nas", state: "mounted" });
			expect(status.sizeBytes).toBeGreaterThan(100 * 1024 * 1024);
			expect(status.freeBytes).toBeGreaterThan(0);
			expect(status.since).toBeGreaterThan(Date.now() - 600_000);
			// Data written through the mount is on the server.
			sh("echo hello-nas > /mnt/neo/nas/from-client.txt");
			expect(
				onServer(["cat", `${NFS_EXPORT}/from-client.txt`]).stdout.trim(),
			).toBe("hello-nas");
		}, 150_000);

		it("options are exactly the fixed list", () => {
			const options = sh("findmnt -no OPTIONS -t nfs /mnt/neo/nas")
				.trim()
				.split(",");
			for (const must of [
				"rw",
				"nosuid",
				"nodev",
				"noexec",
				"hard",
				"nolock",
				"vers=3",
				"proto=tcp",
				"timeo=150",
				"retrans=3",
			])
				expect(options, must).toContain(must);
			for (const never of ["suid", "exec", "soft", "dev", "vers=4"])
				expect(options, never).not.toContain(never);
			const unit = sh(`cat ${UNITS}/mnt-neo-nas.mount`);
			expect(unit).toContain(
				"Options=vers=3,rw,hard,timeo=150,retrans=3,noexec,nosuid,nodev,_netdev,nofail,x-systemd.mount-timeout=30s,proto=tcp,nolock",
			);
		});

		it("noexec: a script on the share cannot run", () => {
			onServer([
				"bash",
				"-c",
				`printf '#!/bin/sh\\necho ran\\n' > ${NFS_EXPORT}/run.sh && chmod 0755 ${NFS_EXPORT}/run.sh`,
			]);
			const r = run(["bash", "-c", "/mnt/neo/nas/run.sh"]);
			expect(r.status).not.toBe(0);
			expect(r.err + r.out).toMatch(/Permission denied/);
			expect(r.out).not.toContain("ran");
		});

		it("the list holds the share, parsed back from the unit", async () => {
			const list = await neo.call("mount.list", {});
			expect(list.find((s) => s.name === "nas")).toEqual(spec("nas", server));
		});

		it("a stopped (frozen) server makes status stalled within 10 s while the helper answers other requests", async () => {
			freezeNfsServer();
			try {
				const started = Date.now();
				const status = neo.call("mount.status", { name: "nas" });
				// Meanwhile the helper serves other connections at once.
				const pingStarted = Date.now();
				expect((await neo.call("helper.ping", {})).version).toBeTypeOf(
					"string",
				);
				expect(Date.now() - pingStarted).toBeLessThan(5000);
				const answer = await status;
				const took = Date.now() - started;
				console.log(
					`stalled share: status answered ${answer.state} in ${took} ms`,
				);
				expect(answer.state).toBe("stalled");
				expect(took).toBeLessThan(10_000);
				// A second ask does not pile up another stuck child.
				const again = await neo.call("mount.status", { name: "nas" });
				expect(again.state).toBe("stalled");
				const stuck = sh("pgrep -c -x stat || true").trim();
				expect(Number(stuck)).toBeLessThanOrEqual(1);
			} finally {
				thawNfsServer();
			}
			// The share comes back by itself.
			let state = "";
			for (let i = 0; i < 40 && state !== "mounted"; i++) {
				state = (await neo.call("mount.status", { name: "nas" })).state;
				if (state !== "mounted") await new Promise((r) => setTimeout(r, 3000));
			}
			expect(state).toBe("mounted");
		}, 240_000);

		it("a busy share is CONFLICT on stop and stays mounted; once free, stop unmounts and remove deletes the units", async () => {
			const holder = spawn(
				"docker",
				["exec", container, "bash", "-c", "cd /mnt/neo/nas && exec sleep 600"],
				{ stdio: "ignore" },
			);
			try {
				await new Promise((r) => setTimeout(r, 1500));
				await expect(
					neo.call("mount.stop", { name: "nas" }),
				).rejects.toMatchObject({ code: "CONFLICT" });
				expect(
					sh("findmnt -no FSTYPE /mnt/neo/nas").trim().split("\n"),
				).toContain("nfs");
			} finally {
				holder.kill();
				run(["pkill", "-x", "sleep"]);
			}
			await new Promise((r) => setTimeout(r, 1000));
			await neo.call("mount.stop", { name: "nas" });
			expect(
				run(["findmnt", "-n", "-t", "nfs", "/mnt/neo/nas"]).status,
			).not.toBe(0);
			const stopped = await neo.call("mount.status", { name: "nas" });
			// disconnected by the owner: it does not mount by itself
			expect(stopped.state).toBe("unmounted");
			expect(stopped.onDemand).toBeUndefined();
			await neo.call("mount.remove", { name: "nas" });
			for (const ext of ["mount", "automount"])
				expect(
					run(["test", "-e", `${UNITS}/mnt-neo-nas.${ext}`]).status,
				).not.toBe(0);
			expect(run(["test", "-e", "/mnt/neo/nas"]).status).not.toBe(0);
			expect((await neo.call("mount.status", { name: "nas" })).state).toBe(
				"missing",
			);
		}, 240_000);

		it("a busy share names its holders, a forced stop detaches it, and that still works after a stop and start", async () => {
			const holdShare = async () => {
				const holder = spawn(
					"docker",
					[
						"exec",
						container,
						"bash",
						"-c",
						"cd /mnt/neo/nas && exec sleep 600",
					],
					{ stdio: "ignore" },
				);
				await new Promise((r) => setTimeout(r, 1500));
				return holder;
			};
			const release = async (holder: ReturnType<typeof spawn>) => {
				holder.kill();
				run(["pkill", "-x", "sleep"]);
				await new Promise((r) => setTimeout(r, 1000));
			};
			const nfsMounted = () =>
				run(["findmnt", "-n", "-t", "nfs", "/mnt/neo/nas"]).status === 0;
			await neo.call("mount.write", { spec: spec("nas", server) });
			await neo.call("mount.start", { name: "nas" });
			try {
				// (a) the refusal names the holder (a root process of full caps: needs CAP_SYS_PTRACE to be readable), (b) force detaches
				let holder = await holdShare();
				const pid = sh("pgrep -x sleep").trim().split("\n")[0];
				await expect(
					neo.call("mount.stop", { name: "nas" }),
				).rejects.toMatchObject({
					code: "CONFLICT",
					message: expect.stringContaining(`sleep (pid ${pid})`),
				});
				expect(nfsMounted()).toBe(true);
				await neo.call("mount.stop", { name: "nas", force: true });
				expect(nfsMounted()).toBe(false);
				await release(holder);
				// (c) after a stop and a start a forced stop still detaches: mount.start puts the automount under the NFS mount again
				await neo.call("mount.start", { name: "nas" });
				expect(nfsMounted()).toBe(true);
				await neo.call("mount.stop", { name: "nas" });
				expect(nfsMounted()).toBe(false);
				await neo.call("mount.start", { name: "nas" });
				expect(nfsMounted()).toBe(true);
				expect(sh("systemctl is-active mnt-neo-nas.automount").trim()).toBe(
					"active",
				);
				holder = await holdShare();
				await expect(
					neo.call("mount.stop", { name: "nas" }),
				).rejects.toMatchObject({ code: "CONFLICT" });
				await neo.call("mount.stop", { name: "nas", force: true });
				expect(nfsMounted()).toBe(false);
				await release(holder);
			} finally {
				run(["pkill", "-x", "sleep"]);
				await neo.call("mount.remove", { name: "nas" }).catch(() => {});
				run(["umount", "-l", "/mnt/neo/nas"]);
			}
		}, 300_000);

		it("uninstalling neo leaves the share mounted and its units in place, and says so", async () => {
			await neo.call("mount.write", { spec: spec("nas", server) });
			await neo.call("mount.start", { name: "nas" });
			const r = run(["bash", `${remote}/neo/install/uninstall.sh`]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("mnt-neo-nas.mount");
			expect(r.out).toContain("they keep working without neod");
			expect(
				sh("findmnt -no FSTYPE /mnt/neo/nas").trim().split("\n"),
			).toContain("nfs");
			expect(sh(`head -n 1 ${UNITS}/mnt-neo-nas.mount`).trim()).toBe(
				"# written by neo-helper",
			);
			expect(sh("cat /mnt/neo/nas/from-client.txt").trim()).toBe("hello-nas");
		}, 240_000);
	});

	it("records whether the Docker kernel could run the NFS cases", () => {
		const a = nfsAvailable();
		console.log(`nfsAvailable: ${JSON.stringify(a)}`);
		expect(typeof a.client).toBe("boolean");
	});
});
