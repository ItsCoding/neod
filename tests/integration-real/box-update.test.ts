import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReleaseTestKey } from "../support/release-test-key.js";
import {
	container,
	ok,
	releaseTarball,
	releaseVersion,
	removeGateway,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";
import {
	type BuildFacts,
	HOST_KEY_DIR,
	newTestKey,
	putPublicKey,
	removePublicKey,
	signManifest,
	testVersion,
} from "./signed-release.js";
import { Api, ORIGIN, waitFor } from "./vm-api.js";

// Both boxes on one release, on real hosts: the main dev-target container is box 1 (the panel), the second one is box 2 (a worker added the
// way the owner does it). Box 1 is moved to newer SIGNED builds through its own self-update; every time it comes up on another release
// it sends its signed build to box 2, whose root helper checks the signature with the self-update's verifier and installs it. Covers an
// update, a second one, box 1 going back (box 2 goes back too, with no build sent), and a build that cannot be installed on box 2 (box 2
// stays on its release, the owner is told, Try again). Throughout, a test VM (software emulation) on box 2 keeps its process, and so does
// libvirt: an update of box 2 must not stop machines or restart libvirt.
//
// The signing key is made when the file runs, in memory; its PUBLIC half goes into /etc/neo/update-keys.d of both containers (the folder
// the helpers read on a dev target) and is removed when the file ends. Every build is a copy of the installed release under another
// VERSION, so the installer has everything it needs. Needs room: each run builds a release and unpacks several copies on both hosts.

const remote = `/var/tmp/neo-box-update-${process.pid}`;
const FLAGS_PANEL = [
	"--no-docker",
	"--no-tailscale",
	"--skip-gateway",
	"--no-nas",
	"--no-cloudflared",
	"--no-netflows",
];
// --no-docker: Docker on a box is worker-docker.test.ts; here it would only add its download to the run.
const FLAGS_BOX = "--allow-tcg --skip-bridge --no-tailscale --no-docker";
const MIB = 1024 * 1024;
const ARCH = "arm64";
const ROOT = "/var/lib/neo-update";
const VM = "neo-keeper";

interface BoxView {
	id: string;
	name: string;
	link: string;
	release: string | null;
	update?: { step: string; message: string | null };
}
interface Run {
	id: string;
	state: string;
	message: string | null;
}
interface State {
	runningVersion: string;
	active: Run | null;
	last: Run | null;
	rollback: { version: string; needsDatabaseCopy: boolean } | null;
}
interface Answer<T> {
	result?: { data: T };
	error?: { message: string };
}
interface Build {
	version: string;
	path: string;
	facts: BuildFacts;
}

describe.skipIf(skipRealHost)("both boxes on one release", () => {
	let work = "";
	let v1 = "";
	let id = "";
	let key: ReleaseTestKey;
	let box2Address = "";
	const api = new Api();

	const boxes = () => api.query<BoxView[]>("boxes.list");
	const box2 = () => boxes().find((b) => b.id === id);
	const state = () => api.query<State>("neoUpdate.get");
	const tryState = (): State | null => {
		try {
			return state();
		} catch {
			return null;
		}
	};
	const confirmed = <T>(path: string, body: unknown): T => {
		api.do("auth.confirm", { password: PASSWORD });
		return api.do<T>(path, body);
	};
	const fileOf = (v: string) => `${remote}/neo-${v}-linux-${ARCH}.tar.gz`;
	const box1Current = () => sh("readlink /opt/neo/current").trim();
	const box2Current = () =>
		runSecond(["readlink", "/opt/neo/current"]).out.trim();
	const box2Status = () =>
		JSON.parse(runSecond(["cat", `${ROOT}/status.json`]).out) as {
			runId: string;
			kind: string;
			state: string;
			version: string;
		};
	const libvirtPid = () =>
		runSecond([
			"systemctl",
			"show",
			"libvirtd.service",
			"--property",
			"MainPID",
			"--value",
		]).out.trim();
	/** The process of the test VM on box 2 (its command line carries `guest=<name>`). */
	const vmPid = () =>
		runSecond(["pgrep", "-f", `guest=${VM}`])
			.out.trim()
			.split("\n")[0] ?? "";
	const vmState = () =>
		runSecond(["virsh", "-c", "qemu:///system", "domstate", VM]).out.trim();
	/** What must hold after every step: the machine on box 2 never noticed. */
	const expectVmUntouched = (pid: string, libvirt: string) => {
		expect(vmPid()).toBe(pid);
		expect(vmState()).toBe("running");
		expect(libvirtPid()).toBe(libvirt);
	};

	/** The public half of the key, in the dev-target folder of box 2 (box 1's goes in with `putPublicKey`). */
	function putKeyOnBox2(): void {
		const tmp = mkdtempSync(join(tmpdir(), "neo-test-pub-"));
		try {
			writeFileSync(join(tmp, "test-host.pub"), key.pubText);
			execFileSync("docker", [
				"cp",
				join(tmp, "test-host.pub"),
				`${SECOND_NAME}:/var/tmp/test-host.pub`,
			]);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
		const r = runSecond([
			"bash",
			"-c",
			`install -d -m 0755 -o root -g root ${HOST_KEY_DIR} && install -m 0644 -o root -g root /var/tmp/test-host.pub ${HOST_KEY_DIR}/test-host.pub && rm -f /var/tmp/test-host.pub`,
		]);
		expect(r.status, r.err).toBe(0);
	}

	/** A copy of the installed release under the version of build `n`; `edit` runs in its folder (`neo/...`). */
	function makeBuild(n: number, edit = "true"): Build {
		const version = testVersion(n);
		const dir = `${remote}/r${n}`;
		const path = fileOf(version);
		sh(
			[
				`rm -rf ${dir}`,
				`cp -a ${remote}/a ${dir}`,
				`echo ${version} > ${dir}/neo/VERSION`,
				`jq '.version="${version}"' ${dir}/neo/app/package.json > ${dir}/pkg.json`,
				`mv ${dir}/pkg.json ${dir}/neo/app/package.json`,
				`cd ${dir} && ${edit}`,
				`tar -czf ${path} -C ${dir} neo`,
				`jq '.entries | length' ${dir}/neo/app/drizzle/meta/_journal.json > ${remote}/r${n}.migrations`,
				`du -sb ${dir}/neo | cut -f1 > ${remote}/r${n}.unpacked`,
				`rm -rf ${dir}`,
			].join(" && "),
		);
		const facts: BuildFacts = {
			version,
			arch: ARCH,
			sha256: sh(`sha256sum ${path}`).split(" ")[0] as string,
			size: Number(sh(`stat -c %s ${path}`)),
			unpackedBytes: Number(sh(`cat ${remote}/r${n}.unpacked`)) + MIB,
			migrations: Number(sh(`cat ${remote}/r${n}.migrations`)),
		};
		return { version, path, facts };
	}

	/** Uploads `build` to box 1 the way the web app does and returns box 1's preview of it. */
	function upload(build: Build): void {
		const size = Number(sh(`stat -c %s ${build.path}`));
		const begun = api.do<{ uploadId: string; chunkBytes: number }>(
			"neoUpdate.upload.begin",
			{
				fileName: `neo-${build.version}-linux-${ARCH}.tar.gz`,
				sizeBytes: size,
			},
		);
		for (let offset = 0; offset < size; offset += begun.chunkBytes) {
			sh(
				`dd if=${build.path} of=${remote}/chunk bs=${MIB} skip=${offset / MIB} count=${begun.chunkBytes / MIB} status=none`,
			);
			const r = api.curl(
				[
					"-i",
					"-X",
					"PUT",
					"-H",
					"content-type: application/octet-stream",
					"-H",
					"Expect:",
					"-H",
					`x-neo-offset: ${offset}`,
					"-H",
					`cookie: ${api.cookie}`,
					"-H",
					`x-neo-csrf: ${api.csrf}`,
					"-H",
					`origin: ${ORIGIN}`,
					"--data-binary",
					`@${remote}/chunk`,
					`http://127.0.0.1:8080/upload/neo-update/${begun.uploadId}`,
				],
				120,
			);
			expect(r.out).toMatch(/^HTTP\/\S+ 204/);
		}
		const signed = signManifest(build.facts, { key });
		const answer = api.mutate("neoUpdate.upload.finish", {
			uploadId: begun.uploadId,
			manifest: signed.manifest,
			signature: signed.signature,
		}) as Answer<unknown>;
		if (answer.error)
			throw new Error(`upload refused: ${answer.error.message}`);
	}

	/** Runs box 1's own self-update (or rollback) and waits until neod is back and the run has ended. */
	async function box1Moves(
		start: () => Run,
		minutes = 15,
	): Promise<{ id: string; state: string; message: string | null }> {
		const started = start();
		return waitFor(
			`run ${started.id} to end`,
			() => {
				const s = tryState();
				return s && !s.active && s.last?.id === started.id ? s.last : null;
			},
			minutes * 60_000,
			2000,
		);
	}
	const box1Update = (b: Build) =>
		box1Moves(() => api.do<Run>("neoUpdate.install", { confirm: b.version }));

	/** Waits until box 2 is online and says `release`. */
	const box2Runs = (release: string, minutes = 20) =>
		waitFor(
			`box-2 to run ${release}`,
			() => {
				try {
					const b = box2();
					return b?.link === "online" && b.release === release ? b : null;
				} catch {
					return null;
				}
			},
			minutes * 60_000,
			3000,
		);

	let vm = { pid: "", libvirt: "" };

	beforeAll(async () => {
		key = newTestKey();
		v1 = releaseVersion();
		work = mkdtempSync(join(tmpdir(), "neo-box-update-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		run(["rm", "-rf", ROOT, "/usr/local/lib/neo/update"]);
		stopSecond();
		startSecond();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		// a gateway or cloudflared that an earlier file of the shard left installed (the uninstaller keeps them by design) fails the
		// verify.sh of a panel installed without them
		removeGateway();
		box2Address = addressOf(SECOND_NAME);
	}, 60 * 60_000);

	afterAll(() => {
		run(["rm", "-f", `${HOST_KEY_DIR}/test-host.pub`]);
		removePublicKey(HOST_KEY_DIR, "test-host");
		run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		run(["rm", "-rf", remote, ROOT, "/usr/local/lib/neo/update"]);
		runSecond(["virsh", "-c", "qemu:///system", "destroy", VM]);
		runSecond(["virsh", "-c", "qemu:///system", "undefine", VM, "--nvram"]);
		stopSecond();
		rmSync(work, { recursive: true, force: true });
	}, 10 * 60_000);

	it(
		"box 1 is a panel on the release it was built as, and box 2 is added the way the owner does it",
		async () => {
			const r = run(
				[
					"bash",
					`${remote}/a/neo/install/install.sh`,
					"--yes",
					"--allow-tcg",
					"--skip-bridge",
					...FLAGS_PANEL,
				],
				undefined,
				1_800_000,
			);
			expect(r.status, r.err + r.out).toBe(0);
			api.signIn(r.out, PASSWORD);
			await api.waitHealthy();
			// No look at GitHub from a test, and the key this dev target trusts for the builds below.
			api.do("neoUpdate.setAutoCheck", { autoCheck: false });
			putPublicKey(key, HOST_KEY_DIR, "test-host");

			const started = confirmed<{ id: string; command: string }>(
				"boxes.addStart",
				{ name: "box-2", color: "teal" },
			);
			id = started.id;
			const added = runSecond(
				[
					"bash",
					"-c",
					`cd /var/tmp && rm -f neo-setup.sh && ${started.command} ${FLAGS_BOX}`,
				],
				{ timeoutMs: 2_400_000 },
			);
			expect(added.status, added.err + added.out).toBe(0);
			const box = await box2Runs(v1, 2);
			expect(box.name).toBe("box-2");
			expect(box.update).toBeUndefined();
			// the same release on both, so nothing was sent: box 2's update folder was never made
			expect(runSecond(["test", "-e", "/var/lib/neo/updates"]).status).not.toBe(
				0,
			);
			expect(box2Address).not.toBe("");
		},
		60 * 60_000,
	);

	it("box 2 trusts the test key, and a machine runs on it: the one whose process every update must leave alone", () => {
		putKeyOnBox2();
		const define = runSecond(
			["virsh", "-c", "qemu:///system", "define", "--file", "/dev/stdin"],
			{
				input: `<domain type='qemu'><name>${VM}</name><memory unit='MiB'>64</memory><vcpu>1</vcpu><os><type arch='aarch64' machine='virt'>hvm</type></os><features><gic version='3'/></features><cpu mode='custom' match='exact'><model>max</model></cpu></domain>`,
			},
		);
		expect(define.status, define.err).toBe(0);
		const start = runSecond([
			"virsh",
			"-c",
			"qemu:///system",
			"start",
			"--domain",
			VM,
		]);
		expect(start.status, start.err).toBe(0);
		vm = { pid: vmPid(), libvirt: libvirtPid() };
		expect(vm.pid).toMatch(/^\d+$/);
		expect(vm.libvirt).toMatch(/^[1-9]\d*$/);
		expectVmUntouched(vm.pid, vm.libvirt);
	}, 120_000);

	it(
		"update: box 1 goes to a signed build, sends it, and box 2's root helper checks and installs it; box 2 answers with it and the machine runs on",
		async () => {
			const b2 = makeBuild(1);
			upload(b2);
			const done = await box1Update(b2);
			expect(done.state, done.message ?? "").toBe("succeeded");
			expect(state().runningVersion).toBe(b2.version);
			expect(box1Current()).toBe(`releases/${b2.version}`);
			const box = await box2Runs(b2.version);
			expect(box.update).toBeUndefined();
			expect(box2Current()).toBe(`releases/${b2.version}`);
			// installed by the box's own root helper, from the signed build: its status file and its kept copy say so
			expect(box2Status()).toMatchObject({
				kind: "update",
				state: "succeeded",
				version: b2.version,
			});
			expect(runSecond(["ls", `${ROOT}/kept`]).out.trim()).toContain(
				b2.version,
			);
			// what was sent to the service user's folder is gone again
			expect(
				runSecond(["bash", "-c", "ls /var/lib/neo/updates | wc -l"]).out.trim(),
			).toBe("0");
			// box 2 never ran the panel
			expect(
				runSecond(["systemctl", "is-active", "neo.service"]).out.trim(),
			).not.toBe("active");
			expectVmUntouched(vm.pid, vm.libvirt);
			expect(
				api
					.query<{ id: string }[]>("attention.list")
					.filter((i) => i.id.startsWith("box-")),
			).toEqual([]);
		},
		60 * 60_000,
	);

	it(
		"a build box 2's root helper does not trust (a changed tarball, a changed manifest, a key it does not know) is refused on the put and apply route: nothing is installed, nothing is staged, nothing is left",
		async () => {
			const stranger = newTestKey();
			const release = box2Current();
			const runBefore = box2Status().runId;
			const releasesBefore = runSecond(["ls", "/opt/neo/releases"]).out;
			const highest = () =>
				runSecond(["bash", "-c", `cat ${ROOT}/highest.json 2>&1`]).out;
			const highestBefore = highest();
			// a build box 2 has never had, newer than everything installed, signed the way box 1's builds are: the way this
			// would be accepted is known (the update above), so a refusal can only be the check that is under test
			const build = makeBuild(9);
			const host = `${tmpdir()}/neo-box-update-send-${process.pid}`;
			const good = "/var/tmp/neo-send-good.tar.gz";
			const bad = "/var/tmp/neo-send-bad.tar.gz";
			const open = "/var/tmp/neo-send-open.json";
			try {
				execFileSync("docker", ["cp", `${container}:${build.path}`, host]);
				execFileSync("docker", ["cp", host, `${SECOND_NAME}:${good}`]);
			} finally {
				rmSync(host, { force: true });
			}
			expect(
				runSecond(["chmod", "0644", good]).status,
				"the build is readable on box 2",
			).toBe(0);
			// the same bytes with one byte changed (the size stays): "changed after signing"
			const flip = runSecond([
				"bash",
				"-c",
				`cp ${good} ${bad} && printf '\\x00\\xff\\x00\\xff' | dd of=${bad} bs=1 seek=4096 conv=notrunc status=none && chmod 0644 ${bad}`,
			]);
			expect(flip.status, flip.err).toBe(0);
			const sum = (file: string) =>
				runSecond(["sha256sum", file]).out.split(" ")[0] ?? "";
			expect(sum(bad)).not.toBe(sum(good));

			/** What box 1 does for `release.put`, on box 2's real agent as the service user: the open line, then the bytes. */
			const put = (file: string, manifest: string, signature: string) => {
				const bytes = Number(runSecond(["stat", "-c", "%s", file]).out.trim());
				const line = `${JSON.stringify({
					kind: "stream",
					op: "release.put",
					args: { sha256: sum(file), bytes, manifest, signature },
				})}\n`;
				expect(runSecond(["tee", open], { input: line }).status).toBe(0);
				const r = runSecond(
					[
						"bash",
						"-c",
						`{ cat ${open}; cat ${file}; } | /opt/neo/bin/neo-agent`,
					],
					{ user: "neo", timeoutMs: 600_000 },
				);
				expect(r.status, r.err).toBe(0);
				// hello, the answer to the first line, the end of the transfer
				expect(r.out).toContain('"done":true');
			};
			/** `release.apply` on box 2's real agent: the answer line. */
			const applyOnBox2 = () =>
				new Promise<{
					ok: boolean;
					error?: { code: string; message: string };
					result?: unknown;
				}>((resolve, reject) => {
					const child = spawn("docker", [
						"exec",
						"-i",
						"-u",
						"neo",
						SECOND_NAME,
						"/opt/neo/bin/neo-agent",
					]);
					const timer = setTimeout(() => {
						child.kill();
						reject(new Error("release.apply did not answer"));
					}, 600_000);
					let text = "";
					child.stdout.on("data", (chunk: Buffer) => {
						text += chunk.toString("utf8");
						for (const line of text.split("\n")) {
							try {
								const parsed = JSON.parse(line) as { ok?: boolean };
								if (typeof parsed.ok === "boolean") {
									clearTimeout(timer);
									child.stdin.end();
									resolve(parsed as never);
								}
							} catch {
								// a partial line, or the hello
							}
						}
					});
					child.on("error", reject);
					child.stdin.write(
						`${JSON.stringify({ kind: "call", op: "release.apply", args: {} })}\n`,
					);
				});
			/** Nothing was installed, staged, started or left for a later apply: the box is as it was. */
			const expectBox2AsBefore = () => {
				expect(box2Current()).toBe(release);
				expect(box2Status().runId).toBe(runBefore);
				expect(runSecond(["ls", "/opt/neo/releases"]).out).toBe(releasesBefore);
				expect(highest()).toBe(highestBefore);
				const rootFiles = runSecond(["ls", ROOT]).out;
				expect(rootFiles).not.toMatch(/staged/);
				expect(
					runSecond([
						"bash",
						"-c",
						"ls -A /var/lib/neo/updates | wc -l",
					]).out.trim(),
				).toBe("0");
				expectVmUntouched(vm.pid, vm.libvirt);
			};

			const cases: {
				name: string;
				file: string;
				manifest: string;
				signature: string;
				message: RegExp;
			}[] = [];
			const trustedSigned = signManifest(build.facts, { key });
			cases.push({
				name: "a tarball changed after signing",
				file: bad,
				...trustedSigned,
				message: /does not match its manifest/,
			});
			cases.push({
				name: "a manifest changed after signing",
				file: good,
				manifest: trustedSigned.manifest.replace(
					"A build made by a real-host test.",
					"A build made by a real-host test, changed.",
				),
				signature: trustedSigned.signature,
				message: /does not match/,
			});
			const strangerSigned = signManifest(build.facts, { key: stranger });
			cases.push({
				name: "a build signed by a key box 2 does not trust",
				file: good,
				...strangerSigned,
				message: /does not trust/,
			});
			try {
				for (const c of cases) {
					expect(c.manifest, c.name).not.toBe("");
					put(c.file, c.manifest, c.signature);
					const answer = await applyOnBox2();
					expect(answer.ok, `${c.name}: ${JSON.stringify(answer)}`).toBe(false);
					expect(answer.error?.code, c.name).toBe("INVALID");
					expect(answer.error?.message ?? "", c.name).toMatch(c.message);
					expectBox2AsBefore();
				}
				// the manifest of the one case that changed it really is another text than the signed one
				expect(cases[1]?.manifest).not.toBe(trustedSigned.manifest);
				// and box 1's view is the same: both boxes still on one release, no attention item
				expect(box2()?.update).toBeUndefined();
			} finally {
				runSecond(["rm", "-f", good, bad, open]);
			}
		},
		30 * 60_000,
	);

	it(
		"a second update, and then box 1 goes back: box 2 goes back too, with no build sent, because it still has the release",
		async () => {
			const first = state().runningVersion;
			const b4 = makeBuild(2);
			upload(b4);
			expect((await box1Update(b4)).state).toBe("succeeded");
			await box2Runs(b4.version);
			expectVmUntouched(vm.pid, vm.libvirt);
			expect(runSecond(["ls", "/opt/neo/releases"]).out).toContain(first);

			// box 1 goes back to the release before (the same migrations: no database copy is asked for)
			expect(state().rollback).toMatchObject({
				version: first,
				needsDatabaseCopy: false,
			});
			const back = await box1Moves(
				() =>
					api.do<Run>("neoUpdate.rollback", {
						confirm: first,
						restoreDatabase: false,
					}),
				15,
			);
			expect(back.state, back.message ?? "").toBe("succeeded");
			expect(state().runningVersion).toBe(first);
			const box = await box2Runs(first);
			expect(box.update).toBeUndefined();
			expect(box2Current()).toBe(`releases/${first}`);
			// the rollback operation of the box did it (a rollback run, not an update), and the newer release stays installed there
			expect(box2Status()).toMatchObject({
				kind: "rollback",
				state: "succeeded",
				version: first,
			});
			expect(runSecond(["ls", "/opt/neo/releases"]).out).toContain(b4.version);
			expectVmUntouched(vm.pid, vm.libvirt);
		},
		90 * 60_000,
	);

	it(
		"a build that cannot be installed on box 2 leaves it on its release: the link says mismatch, actions are refused, the owner is told, and Try again tries once more",
		async () => {
			const running = state().runningVersion;
			// box 1 takes it, box 2 does not: the installer of this build refuses a worker before it changes anything
			const bad = makeBuild(
				3,
				`printf '\\nif neo_is_worker; then die "test build: refused on a worker"; fi\\n' >> neo/install/stages/10-preflight.sh`,
			);
			upload(bad);
			expect((await box1Update(bad)).state).toBe("succeeded");

			const failed = await waitFor(
				"the update of box-2 to fail",
				() => {
					try {
						const b = box2();
						return b?.update?.step === "failed" ? b : null;
					} catch {
						return null;
					}
				},
				20 * 60_000,
				3000,
			);
			expect(failed.update?.message ?? "").toMatch(
				/could not install release .*The installer failed/,
			);
			// it is still on its release, still reachable (lists stay readable), and nothing was stopped
			expect(failed.link).toBe("mismatch");
			expect(failed.release).toBe(running);
			expect(box2Current()).toBe(`releases/${running}`);
			expectVmUntouched(vm.pid, vm.libvirt);
			expect(box2Status()).toMatchObject({ kind: "update", state: "failed" });
			// the owner is told, with the way out
			const item = api
				.query<{ id: string; title: string; detail: string }[]>(
					"attention.list",
				)
				.find((i) => i.id === `box-update:${id}`);
			expect(item?.title).toBe("box-2 could not be updated");
			expect(item?.detail).toContain("Try again");
			// an action is refused with the words of the update
			api.do("auth.confirm", { password: PASSWORD });
			const refused = api.mutate("boxes.reboot", { id });
			expect(refused.error?.message ?? "").toMatch(
				/box-2 .*could not be updated/,
			);

			// Try again: a new run on box 2, which ends the same way, and the machine is still not touched
			const before = box2Status().runId;
			api.do("boxes.updateRetry", { id });
			await waitFor(
				"a new run on box-2",
				() => box2Status().runId !== before,
				10 * 60_000,
				3000,
			);
			await waitFor(
				"the second try to fail",
				() => {
					const b = box2();
					return b?.update?.step === "failed" ? b : null;
				},
				10 * 60_000,
				3000,
			);
			expectVmUntouched(vm.pid, vm.libvirt);

			// box 1 goes back to the release box 2 runs: the two are equal again and the failure is gone
			const back = await box1Moves(
				() =>
					api.do<Run>("neoUpdate.rollback", {
						confirm: running,
						restoreDatabase: false,
					}),
				15,
			);
			expect(back.state, back.message ?? "").toBe("succeeded");
			const box = await box2Runs(running, 5);
			expect(box.update).toBeUndefined();
			expect(
				api
					.query<{ id: string }[]>("attention.list")
					.filter((i) => i.id.startsWith("box-")),
			).toEqual([]);
			expectVmUntouched(vm.pid, vm.libvirt);
		},
		120 * 60_000,
	);
});
