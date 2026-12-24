import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHelperContract } from "../../packages/host/src/contract/helper.contract.js";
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

// neo-helper (4.1m) installed by the real installer on the dev target: socket activation, the socket's owner and mode,
// who may talk to it, and the three operations against real libvirt-style files. The client is the real
// createRealHelper; only the `connect` seam differs: the socket is inside the container, so each connection is a
// `docker exec` that relays stdin/stdout to the socket as the given user.
const remote = `/var/tmp/neo-helper-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const LOGS = "/var/log/libvirt/qemu";
const IMAGES = "/var/lib/libvirt/images/neo-vms";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;

/** A duplex stream wired to the helper's socket by a process in the container running as `user`. */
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

const helperAs = (user: string, timeoutMs = 20_000): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs });

const SCRATCH = "ct-helper-";

const cleanup = () =>
	sh(
		`rm -f ${LOGS}/${SCRATCH}*.log ${IMAGES}/${SCRATCH}* 2>/dev/null; systemctl stop neo-helper.service 2>/dev/null || true; true`,
	);

describe.skipIf(skipRealHost)("neo-helper on the dev target", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-helper-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		// A fresh host has neither libvirt folder the helper writes firmware state to (I-2): take away the empty ones so
		// that the installer is the one that makes them, before the helper ever runs.
		sh(
			"systemctl stop neo-helper.service 2>/dev/null; rmdir /var/lib/libvirt/qemu/nvram /var/lib/libvirt/swtpm /var/lib/libvirt/neo-firmware 2>/dev/null; true",
		);
		const result = install(remote);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
		// Scratch files in the places libvirt uses: root-owned logs, images owned by libvirt-qemu, both mode 0600.
		sh(`mkdir -p ${LOGS} ${IMAGES}`);
		sh(
			`printf 'line one\\nline two\\nline three\\nline four\\n' > ${LOGS}/${SCRATCH}vm.log; chmod 0600 ${LOGS}/${SCRATCH}vm.log`,
		);
		sh(
			`qemu-img create -q -f qcow2 ${IMAGES}/${SCRATCH}disk.qcow2 16M && qemu-img snapshot -c snap-one ${IMAGES}/${SCRATCH}disk.qcow2 && qemu-img create -q -f qcow2 -b ${IMAGES}/${SCRATCH}disk.qcow2 -F qcow2 ${IMAGES}/${SCRATCH}overlay.qcow2 && chown libvirt-qemu ${IMAGES}/${SCRATCH}* && chmod 0600 ${IMAGES}/${SCRATCH}*`,
		);
	}, 15 * 60_000);

	afterAll(() => {
		cleanup();
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	it("the socket is enabled, listening, root:neo 0660 in a root:neo 0750 directory", () => {
		expect(
			run(["systemctl", "is-enabled", "neo-helper.socket"]).out.trim(),
		).toBe("enabled");
		expect(
			run(["systemctl", "is-active", "neo-helper.socket"]).out.trim(),
		).toBe("active");
		expect(sh(`stat -c '%a %U:%G' ${SOCKET}`).trim()).toBe("660 root:neo");
		expect(sh("stat -c '%a %U:%G' /run/neo-helper").trim()).toBe(
			"750 root:neo",
		);
	});

	it("a rerun of the stage puts the socket directory back in the neo group", () => {
		sh("chgrp root /run/neo-helper");
		const r = run([
			"bash",
			"-c",
			`set -euo pipefail; HERE=${remote}/neo/install; . $HERE/lib.sh; . $HERE/stages/67-helper.sh`,
		]);
		expect(r.status, r.err + r.out).toBe(0);
		expect(sh("stat -c '%U:%G' /run/neo-helper").trim()).toBe("root:neo");
	});

	it("a rerun of the stage after the neo group got another number recreates the socket in the group", () => {
		const gid = Number(sh("getent group neo | cut -d: -f3").trim());
		try {
			// The socket keeps the number it was made with; the group is now another one.
			sh(`groupmod -g ${gid + 700} neo`);
			expect(sh(`stat -c '%g' ${SOCKET}`).trim()).toBe(String(gid));
			const r = run([
				"bash",
				"-c",
				`set -euo pipefail; HERE=${remote}/neo/install; . $HERE/lib.sh; . $HERE/stages/67-helper.sh`,
			]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(sh(`stat -c '%a %U:%G' ${SOCKET}`).trim()).toBe("660 root:neo");
			expect(sh("stat -c '%a %U:%G' /run/neo-helper").trim()).toBe(
				"750 root:neo",
			);
		} finally {
			// The files of neo keep their number: put the group back so the rest of the file (and the host) is as it was.
			sh(`groupmod -g ${gid} neo; systemctl restart neo-helper.socket`);
		}
	});

	it("the sandbox scores below 4.0 in systemd-analyze security", () => {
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
		console.log(`systemd-analyze security neo-helper.service: ${score}`);
		expect(score).toBeLessThan(4.0);
	});

	it("only root and the neo user can open the socket", () => {
		const probe = (user: string) =>
			run(
				[
					NODE,
					"-e",
					'require("net").connect(process.argv[1]).on("connect",()=>process.exit(0)).on("error",e=>{console.error(e.code);process.exit(3)})',
					SOCKET,
				],
				user,
				30_000,
			);
		expect(probe("neo").status).toBe(0);
		expect(probe("root").status).toBe(0);
		for (const user of ["nobody", "user"]) {
			const r = probe(user);
			expect(r.status, user).toBe(3);
			expect(r.err.trim(), user).toMatch(/^(EACCES|EPERM)$/);
		}
	});

	it("neo is served; nobody and the login user get UNAVAILABLE from the client", async () => {
		const out = await helperAs("neo").call("helper.ping", {});
		expect(out.version.length).toBeGreaterThan(0);
		for (const user of ["nobody", "user"])
			await expect(
				helperAs(user).call("helper.ping", {}),
			).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
	});

	it("reads a log the neo user cannot read, and refuses what is not a plain log", async () => {
		const neo = run(["cat", `${LOGS}/${SCRATCH}vm.log`], "neo");
		expect(neo.status).not.toBe(0);
		const helper = helperAs("neo");
		const out = await helper.call("qemu.log.tail", {
			domain: `${SCRATCH}vm`,
			lines: 2,
		});
		expect(out.lines).toEqual(["line three", "line four"]);
		expect(out.truncated).toBe(true);
		const all = await helper.call("qemu.log.tail", {
			domain: `${SCRATCH}vm`,
			lines: 100,
		});
		expect(all.lines).toHaveLength(4);
		expect(all.truncated).toBe(false);

		// A symlink in the log directory, a directory, a FIFO: none is read, and the answer says nothing about /etc.
		sh(
			`ln -sf /etc/hostname ${LOGS}/${SCRATCH}link.log; mkdir -p ${LOGS}/${SCRATCH}dir.log; mkfifo ${LOGS}/${SCRATCH}fifo.log`,
		);
		for (const name of ["link", "dir", "fifo"]) {
			await expect(
				helper.call("qemu.log.tail", {
					domain: `${SCRATCH}${name}`,
					lines: 5,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		sh(
			`rm -rf ${LOGS}/${SCRATCH}link.log ${LOGS}/${SCRATCH}dir.log ${LOGS}/${SCRATCH}fifo.log`,
		);
	}, 60_000);

	it("reads the header of an image with internal snapshots and of an overlay with a backing file", async () => {
		const helper = helperAs("neo");
		const disk = await helper.call("qemu-img.info", {
			pool: "neo-vms",
			volume: `${SCRATCH}disk.qcow2`,
		});
		expect(disk).toMatchObject({
			format: "qcow2",
			virtualSize: 16 * 1024 * 1024,
			backing: false,
		});
		expect(disk.snapshots.map((s) => s.name)).toEqual(["snap-one"]);
		const overlay = await helper.call("qemu-img.info", {
			pool: "neo-vms",
			volume: `${SCRATCH}overlay.qcow2`,
		});
		expect(overlay.backing).toBe(true);
	}, 60_000);

	// Review m-2: the helper picks `-f` from the first four bytes, which a guest writes into its raw disk. `qemu-img info` opens neither a
	// backing file nor (QEMU 9.1 and later, CVE-2024-4467) an external data file. Both are FIFOs here, which an open for reading waits on:
	// an answer that comes back at once shows that nothing they name was opened.
	it("describes a header that names a backing file or a data file without opening what it names", async () => {
		const fifo = `/var/tmp/${SCRATCH}fifo`;
		const data = `/var/tmp/${SCRATCH}data`;
		sh(
			`rm -f ${fifo} ${data}; mkfifo ${fifo} && qemu-img create -q -f qcow2 -u -b ${fifo} -F raw ${IMAGES}/${SCRATCH}names-backing.qcow2 16M && qemu-img create -q -f qcow2 -o data_file=${data} ${IMAGES}/${SCRATCH}names-data.qcow2 16M && rm -f ${data} && mkfifo ${data} && chown libvirt-qemu ${IMAGES}/${SCRATCH}names-* && chmod 0600 ${IMAGES}/${SCRATCH}names-*`,
		);
		try {
			const helper = helperAs("neo", 30_000);
			const started = Date.now();
			const backing = await helper.call("qemu-img.info", {
				pool: "neo-vms",
				volume: `${SCRATCH}names-backing.qcow2`,
			});
			expect(backing).toMatchObject({ format: "qcow2", backing: true });
			// described or refused, but at once: an open of the FIFO would wait until the helper's time limit
			const answer = await helper
				.call("qemu-img.info", {
					pool: "neo-vms",
					volume: `${SCRATCH}names-data.qcow2`,
				})
				.then(
					() => "described",
					(error: { code?: string }) => error.code ?? "error",
				);
			expect(answer).not.toBe("UNAVAILABLE");
			expect(Date.now() - started).toBeLessThan(15_000);
		} finally {
			sh(`rm -f ${fifo} ${data}`);
		}
	}, 60_000);

	it("refuses an image that is a symlink out of the pool", async () => {
		sh(`ln -sf /etc/hostname ${IMAGES}/${SCRATCH}escape.qcow2`);
		await expect(
			helperAs("neo").call("qemu-img.info", {
				pool: "neo-vms",
				volume: `${SCRATCH}escape.qcow2`,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	}, 60_000);

	describe("VM firmware state (4.3a read, 4.3c write)", () => {
		const NVRAM = "/var/lib/libvirt/qemu/nvram";
		const SWTPM = "/var/lib/libvirt/swtpm";
		const RUN = "/run/libvirt/qemu";
		const UUID = "5e6a0c1e-9d3b-4f6e-8a41-0b7c2d9e3f10";
		const UUID2 = "7b1d4c2a-3e5f-4a60-9b71-1c8d3e0f4a21";
		const b64 = (text: string) => Buffer.from(text).toString("base64");
		const tpmDir = (uuid: string) => `${SWTPM}/${uuid}/tpm2`;

		afterAll(() => {
			sh(
				`rm -rf ${NVRAM}/${SCRATCH}* ${SWTPM}/${UUID} ${SWTPM}/${UUID2} ${RUN}/${SCRATCH}*; true`,
			);
		});

		it("the installer made the folders before the helper ever ran, and a helper that was alive before a machine existed can write there", async () => {
			expect(
				sh(`stat -c '%a %U:%G' ${NVRAM} ${SWTPM} /var/lib/libvirt/neo-firmware`)
					.trim()
					.split("\n"),
			).toEqual([
				"755 libvirt-qemu:libvirt-qemu",
				"711 root:root",
				"700 root:root",
			]);
			// A helper process is alive (it ends after 60 s without a request) when the first stage of a new machine arrives.
			const helper = helperAs("neo");
			await helper.call("helper.ping", {});
			await helper.call("vm.firmware.write", {
				name: `${SCRATCH}first`,
				uuid: UUID2,
				step: "stage",
				nvram: b64("first nvram"),
				tpm: [{ name: "tpm2-00.permall", data: b64("first tpm") }],
			});
			await helper.call("vm.firmware.write", {
				name: `${SCRATCH}first`,
				uuid: UUID2,
				step: "revert",
			});
		}, 60_000);

		it(
			"the installer makes a missing firmware folder itself (libvirt is running and does not), and ends a helper that started without it",
			async () => {
				// A helper alive now, then the folders go: the next install must make them and stop that helper.
				await helperAs("neo").call("helper.ping", {});
				// Only this file's scratch is in them; whatever happens, the folders are there again for the next test.
				sh(
					`rm -rf ${NVRAM}/${SCRATCH}* ${SWTPM}/${UUID} ${SWTPM}/${UUID2}; rmdir ${NVRAM} ${SWTPM}`,
				);
				try {
					const result = install(remote);
					expect(result.status, result.err).toBe(0);
					expect(result.out + result.err).toContain(`created ${SWTPM}`);
					expect(
						sh(`stat -c '%a %U:%G' ${NVRAM} ${SWTPM}`).trim().split("\n"),
					).toEqual(["755 libvirt-qemu:libvirt-qemu", "711 root:root"]);
					// The helper that answers now started after the folders existed (neo's own checks wake it again at once).
					const helper = helperAs("neo");
					const args = {
						name: `${SCRATCH}reinstall`,
						uuid: UUID2,
						step: "stage" as const,
						nvram: b64("n"),
						tpm: [{ name: "tpm2-00.permall", data: b64("t") }],
					};
					await helper.call("vm.firmware.write", args);
					await helper.call("vm.firmware.write", { ...args, step: "revert" });
				} finally {
					sh(
						`install -d -m 0755 -o libvirt-qemu -g libvirt-qemu ${NVRAM}; install -d -m 0711 -o root -g root ${SWTPM}`,
					);
				}
			},
			15 * 60_000,
		);

		it("a folder swapped for a symlink while the helper works changes nothing outside (real /proc, run inside the target)", () => {
			const scratch = `/var/tmp/neo-race-${process.pid}`;
			sh(`rm -rf ${scratch}; mkdir -p ${scratch}`);
			const out = run([
				NODE,
				"/opt/neo/current/app/dist/helper/firmware-race.js",
				"--run-race",
				scratch,
			]);
			sh(`rm -rf ${scratch}`);
			// the answer: nothing outside changed, and nothing from outside was kept aside
			expect(out.out.trim(), out.err).toBe("[]");
			expect(out.status, out.err).toBe(0);
			// the helper's journal: every step that replaced a file says where the older one is, and there is no other complaint
			const said = out.err.trim().split("\n");
			expect([...new Set(said)]).toEqual([
				expect.stringMatching(
					new RegExp(
						`^neo-helper: older UEFI or TPM files of machine ([0-9a-f-]{36}) were not deleted, they are kept in ${scratch}/kept/\\1$`,
					),
				),
			]);
		}, 60_000);

		it("reads the NVRAM file and the TPM files the neo user cannot read, and reports what it did not copy", async () => {
			sh(
				`mkdir -p ${tpmDir(UUID)} && printf 'nvram-bytes' > ${NVRAM}/${SCRATCH}fw_VARS.qcow2 && printf 'tpm-state' > ${tpmDir(UUID)}/tpm2-00.permall && chmod 0600 ${NVRAM}/${SCRATCH}fw_VARS.qcow2 ${tpmDir(UUID)}/tpm2-00.permall && ln -sf /etc/hostname ${tpmDir(UUID)}/link && mkfifo ${tpmDir(UUID)}/fifo`,
			);
			expect(
				run(["cat", `${NVRAM}/${SCRATCH}fw_VARS.qcow2`], "neo").status,
			).not.toBe(0);
			const out = await helperAs("neo").call("vm.firmware.read", {
				name: `${SCRATCH}fw`,
				uuid: UUID,
			});
			expect(Buffer.from(out.nvram ?? "", "base64").toString()).toBe(
				"nvram-bytes",
			);
			expect(out.tpm?.map((f) => f.name)).toEqual(["tpm2-00.permall"]);
			expect(Buffer.from(out.tpm?.[0]?.data ?? "", "base64").toString()).toBe(
				"tpm-state",
			);
			expect([...out.skipped].sort()).toEqual(["fifo", "link"]);
			// Nothing of /etc leaked into the answer.
			expect(JSON.stringify(out)).not.toContain(
				Buffer.from(sh("cat /etc/hostname")).toString("base64"),
			);
		}, 60_000);

		it("refuses a symlink where the NVRAM file should be, and does not follow it", async () => {
			sh(`ln -sf /etc/hostname ${NVRAM}/${SCRATCH}link_VARS.qcow2`);
			await expect(
				helperAs("neo").call("vm.firmware.read", {
					name: `${SCRATCH}link`,
					uuid: UUID2,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		}, 60_000);

		it("stages, commits and reverts the state of a stopped machine: the TPM files go to the swtpm owner in 0600, and no .neo-new file stays", async () => {
			const helper = helperAs("neo");
			const name = `${SCRATCH}wr`;
			const owner = sh(
				"awk -F'\"' '/^swtpm_user/ {print $2}' /etc/libvirt/qemu.conf 2>/dev/null || true",
			).trim();
			const user = owner || "tss";
			await helper.call("vm.firmware.write", {
				name,
				uuid: UUID2,
				step: "stage",
				nvram: b64("new nvram"),
				tpm: [{ name: "tpm2-00.permall", data: b64("new tpm") }],
			});
			expect(sh(`ls ${NVRAM}`)).toContain(`${name}_VARS.qcow2.neo-new`);
			// Revert leaves nothing behind.
			await helper.call("vm.firmware.write", {
				name,
				uuid: UUID2,
				step: "revert",
			});
			expect(
				sh(
					`ls ${NVRAM}/${name}_VARS.qcow2* ${SWTPM}/${UUID2}/tpm2 2>/dev/null || true`,
				),
			).not.toMatch(/neo-new/);
			await helper.call("vm.firmware.write", {
				name,
				uuid: UUID2,
				step: "stage",
				nvram: b64("new nvram"),
				tpm: [{ name: "tpm2-00.permall", data: b64("new tpm") }],
			});
			await helper.call("vm.firmware.write", {
				name,
				uuid: UUID2,
				step: "commit",
			});
			expect(sh(`cat ${NVRAM}/${name}_VARS.qcow2`)).toBe("new nvram");
			expect(sh(`cat ${tpmDir(UUID2)}/tpm2-00.permall`)).toBe("new tpm");
			expect(
				sh(`stat -c '%a %U' ${tpmDir(UUID2)}/tpm2-00.permall`).trim(),
			).toBe(`600 ${user}`);
			expect(sh(`stat -c '%a %U' ${tpmDir(UUID2)}`).trim()).toBe(`700 ${user}`);
			expect(
				sh(`ls ${NVRAM}/${name}_VARS.qcow2* ${tpmDir(UUID2)}`),
			).not.toMatch(/neo-new|neo-prev/);
		}, 60_000);

		it("refuses a write while libvirt shows the domain running, and names that are not plain names or uuids that are not uuids never reach a file", async () => {
			const helper = helperAs("neo");
			sh(`mkdir -p ${RUN} && touch ${RUN}/${SCRATCH}busy.xml`);
			await expect(
				helper.call("vm.firmware.write", {
					name: `${SCRATCH}busy`,
					uuid: UUID2,
					step: "stage",
					nvram: b64("x"),
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(sh(`ls ${NVRAM}`)).not.toContain(`${SCRATCH}busy`);
			for (const bad of [
				{ name: "../escape", uuid: UUID2 },
				{ name: `${SCRATCH}x`, uuid: "../../etc" },
			])
				await expect(
					helper.call("vm.firmware.write", {
						...bad,
						step: "stage",
						nvram: b64("x"),
					} as never),
				).rejects.toBeDefined();
		}, 60_000);
	});

	it("writes one journal line per request, with the operation and no file content", async () => {
		await helperAs("neo").call("qemu.log.tail", {
			domain: `${SCRATCH}vm`,
			lines: 1,
		});
		const journal = run([
			"journalctl",
			"-u",
			"neo-helper.service",
			"--no-pager",
			"-o",
			"cat",
			"-n",
			"50",
		]);
		expect(journal.out).toMatch(
			/neo-helper op=qemu\.log\.tail args=\{"domain":"ct-helper-vm","lines":1\} ok=true ms=\d+/,
		);
		expect(journal.out).not.toContain("line four");
	}, 60_000);

	it("ends after 60 s without a request and the next request starts it again", async () => {
		// A neo.service that an earlier file of the shard left installed asks the helper (mount.list) every 60 s, as often as the
		// helper's idle time: the helper would never end. No request but this test's own: the service is stopped for the wait.
		// (Files that need it install it again.)
		run(["systemctl", "stop", "neo.service"]);
		await helperAs("neo").call("helper.ping", {});
		expect(
			run(["systemctl", "is-active", "neo-helper.service"]).out.trim(),
		).toBe("active");
		const deadline = Date.now() + 100_000;
		let state = "active";
		while (Date.now() < deadline) {
			state = run(["systemctl", "is-active", "neo-helper.service"]).out.trim();
			if (state !== "active") break;
			await new Promise((done) => setTimeout(done, 5000));
		}
		// who kept it busy: the last requests it logged, and the processes that hold its socket
		const why =
			state === "inactive"
				? ""
				: run([
						"bash",
						"-c",
						"journalctl -u neo-helper.service --no-pager --since '-150 s' | tail -n 40; ss -xp | grep -i helper | head -n 10",
					]).out;
		expect(state, why).toBe("inactive");
		expect(
			run(["systemctl", "is-active", "neo-helper.socket"]).out.trim(),
		).toBe("active");
		const again = await helperAs("neo").call("helper.ping", {});
		expect(again.version.length).toBeGreaterThan(0);
	}, 180_000);

	runHelperContract(
		"real client, real helper on the dev target",
		() => ({
			helper: helperAs("neo"),
			knownDomain: `${SCRATCH}vm`,
			unknownDomain: "ct-helper-nothing",
			knownVolume: `${SCRATCH}disk.qcow2`,
			unknownVolume: "ct-helper-nothing.qcow2",
		}),
		() => helperAs("nobody", 5000),
	);
});
