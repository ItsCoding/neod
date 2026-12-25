import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReleaseTestKey } from "../support/release-test-key.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	releaseVersion,
	removeGateway,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { PASSWORD, removeNeoHost } from "./neo-host.js";
import {
	type BuildFacts,
	HOST_KEY_DIR,
	NIGHTLY_KEY_DIR,
	newTestKey,
	putPublicKey,
	removePublicKey,
	signManifest,
	testVersion,
} from "./signed-release.js";
import { Api, ORIGIN, waitFor } from "./vm-api.js";

// Settings > Updates > neo on a real systemd host (the dev target): a SIGNED release is uploaded in chunks with its manifest and
// signature, checked by neo and again by the root helper, installed by the root installer in the transient unit `neo-update`
// (which outlives neo's restart), undone by itself when the new release does not come up, and rolled back by hand.
//
// The signing key is made by this file when it runs, in memory (SLH-DSA through node:crypto); only its PUBLIC half goes to the
// dev target, into /etc/neo/update-keys.d (the folder the helper reads on a dev target and nowhere else), and is removed when the
// file ends. Every build here is a copy of the real release under another VERSION, so the installer has everything it needs.

const remote = `/var/tmp/neo-update-test-${process.pid}`;
const SURVIVOR = "neo-test-survivor";
// What update_flags() (install/update/lib.sh) derives on a host like this one (no Docker, gateway, cloudflared, NAS or tailscale).
const FLAGS = [
	"--no-docker",
	"--skip-gateway",
	"--no-cloudflared",
	"--no-nas",
	"--no-tailscale",
];
const MIB = 1024 * 1024;
const ARCH = "arm64";
const PENDING = "/var/lib/neo/updates";
const ROOT = "/var/lib/neo-update";

interface Summary {
	version: string;
	arch: string;
	migrations: number;
	runningVersion: string;
	sha256: string;
	channel: string;
	keyId: string;
	source: string;
}
interface Run {
	id: string;
	kind: string;
	state: string;
	fromVersion: string;
	toVersion: string;
	dbCopy: string | null;
	message: string | null;
	reason: string | null;
	channel: string | null;
	signedBy: string | null;
	source: string;
}
interface State {
	runningVersion: string;
	runningMigrations: number;
	releases: { version: string; active: boolean }[];
	rollback: {
		version: string;
		needsDatabaseCopy: boolean;
		dbCopy: string | null;
	} | null;
	pending: Summary | null;
	upload: unknown;
	active: Run | null;
	last: Run | null;
	available: boolean;
	feed: { keys: { id: string; name: string; where: string }[] };
}
interface Build {
	version: string;
	path: string;
	facts: BuildFacts;
}
interface Answer<T> {
	result?: { data: T };
	error?: { message: string };
}

describe.skipIf(skipRealHost)(
	"neod updates itself from a signed release (Settings > Updates > neo)",
	() => {
		let work = "";
		let v1 = "";
		let api = new Api();
		/** Trusted by this host (its public half is in /etc/neo/update-keys.d). */
		let key: ReleaseTestKey;
		/** Never trusted anywhere. */
		let stranger: ReleaseTestKey;
		/** Trusted for nightly builds only (its public half is in the shipped `nightly/` folder). */
		let nightlyKey: ReleaseTestKey;
		let b2: Build;

		const fileOf = (v: string) => `${remote}/neo-${v}-linux-${ARCH}.tar.gz`;
		const state = () => api.query<State>("neoUpdate.get");
		const tryState = (): State | null => {
			try {
				return state();
			} catch {
				return null;
			}
		};
		const current = () => sh("readlink /opt/neo/current").trim();
		const unitPid = (unit: string) =>
			ok([
				"systemctl",
				"show",
				unit,
				"--property",
				"MainPID",
				"--value",
			]).trim();
		const mainPid = () => unitPid("neo.service");
		const survivorPid = () => unitPid(SURVIVOR);
		const exists = (path: string) => run(["test", "-e", path]).status === 0;
		/**
		 * The run writes its status file before it clears the unpacked release (`update_clear_staged`, a whole tree) and ends its
		 * unit: on a slow disk a poll that sees the end in the status can still find `staged/` and a unit that is running, and
		 * the helper then refuses the next run with "An update is already running". Waits for the unit to be gone.
		 */
		const unitGone = () =>
			waitFor(
				"neo-update.service to end",
				() =>
					!["active", "activating", "deactivating"].includes(
						run(["systemctl", "is-active", "neo-update.service"]).out.trim(),
					),
				5 * 60_000,
				1000,
			);
		const highest = () =>
			(
				JSON.parse(sh(`cat ${ROOT}/highest.json`)) as {
					version: string;
				}
			).version;
		const statusFile = () =>
			JSON.parse(sh(`cat ${ROOT}/status.json`)) as {
				state: string;
				kind: string;
			};

		/** A copy of the installed release under the version of build `n`, signed facts included; `edit` runs in its folder (`neo/...`). */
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

		/** The edit that gives a build one migration more than the one it is copied from: its journal entry and its file. */
		const EXTRA_MIGRATION = [
			'jq \'.entries += [{idx: (.entries|length), version: "6", when: 4102444800000, tag: "0099_test_extra", breakpoints: true}]\' neo/app/drizzle/meta/_journal.json > j.json',
			"mv j.json neo/app/drizzle/meta/_journal.json",
			"echo 'CREATE TABLE IF NOT EXISTS neo_update_test_extra (id integer);' > neo/app/drizzle/0099_test_extra.sql",
		].join(" && ");

		/** Sends `path` the way the web app does (begin, PUT chunks with offsets) and returns the upload id. */
		function send(path: string, fileName: string): string {
			const size = Number(sh(`stat -c %s ${path}`));
			const begun = api.do<{ uploadId: string; chunkBytes: number }>(
				"neoUpdate.upload.begin",
				{ fileName, sizeBytes: size },
			);
			expect(begun.chunkBytes % MIB).toBe(0);
			for (let offset = 0; offset < size; offset += begun.chunkBytes) {
				sh(
					`dd if=${path} of=${remote}/chunk bs=${MIB} skip=${offset / MIB} count=${begun.chunkBytes / MIB} status=none`,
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
			return begun.uploadId;
		}

		const finish = (
			uploadId: string,
			signed: { manifest: string; signature: string },
		) =>
			api.mutate("neoUpdate.upload.finish", {
				uploadId,
				manifest: signed.manifest,
				signature: signed.signature,
			}) as Answer<Summary>;

		/** Uploads `build` with a good signature of `key` and returns its preview; throws when it is refused. */
		function stage(build: Build): Summary {
			const answer = finish(
				send(build.path, `neo-${build.version}-linux-${ARCH}.tar.gz`),
				signManifest(build.facts, { key }),
			);
			if (answer.error)
				throw new Error(`upload refused: ${answer.error.message}`);
			return answer.result?.data as Summary;
		}

		/** A small stand-in for a tarball: the refusals that come before any look at the archive do not need 150 MB. */
		function smallFile(name: string, size = 1024): string {
			const path = `${remote}/${name}`;
			sh(`head -c ${size} /dev/zero | tr '\\0' 'x' > ${path}`);
			return path;
		}

		/** Changes the byte at `offset` of `path` in place and returns the one that was there. */
		function flipByte(path: string, offset: number): number {
			const was = Number(
				sh(
					`dd if=${path} bs=1 skip=${offset} count=1 status=none | od -An -tu1`,
				).trim(),
			);
			writeByte(path, offset, (was + 1) % 256);
			return was;
		}
		function writeByte(path: string, offset: number, value: number) {
			sh(
				`printf '\\${value.toString(8).padStart(3, "0")}' | dd of=${path} bs=1 seek=${offset} count=1 conv=notrunc status=none`,
			);
		}

		/** Replaces one of the three files of the finished upload with `text` (neo's, 0600), as a neo that was taken over could. */
		function replacePending(name: string, text: string) {
			const tmp = mkdtempSync(join(tmpdir(), "neo-pending-"));
			writeFileSync(join(tmp, "f"), text);
			execFileSync("docker", ["cp", join(tmp, "f"), `${container}:/var/tmp/f`]);
			sh(
				`install -m 0600 -o neo -g neo /var/tmp/f ${PENDING}/${name} && rm -f /var/tmp/f`,
			);
		}

		/** Starts the run and waits until neo has closed it (neo restarts in the middle: the polls fail for a while). */
		async function finishRun(start: () => Run, minutes = 12): Promise<Run> {
			const started = start();
			expect(["preparing", "running"]).toContain(started.state);
			const last = await waitFor(
				`run ${started.id} to end`,
				() => {
					const s = tryState();
					return s && !s.active && s.last?.id === started.id ? s.last : null;
				},
				minutes * 60_000,
				2000,
			);
			await unitGone();
			return last;
		}
		const update = (v: string, minutes?: number) =>
			finishRun(
				() => api.do<Run>("neoUpdate.install", { confirm: v }),
				minutes,
			);

		/** Nothing was unpacked, nothing switched: what a refusal must leave. */
		function expectUntouched() {
			expect(exists(`${ROOT}/staged`)).toBe(false);
			expect(exists(`${ROOT}/staged.json`)).toBe(false);
			expect(current()).toBe(`releases/${v1}`);
			expect(state().active).toBeNull();
		}

		beforeAll(async () => {
			key = newTestKey();
			stranger = newTestKey();
			nightlyKey = newTestKey();
			v1 = releaseVersion();
			work = mkdtempSync(join(tmpdir(), "neo-update-real-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			removeNeo();
			// The install below is --skip-gateway: a gateway an earlier file left (the uninstaller keeps Caddy) fails its verify.sh.
			removeGateway();
			run(["rm", "-rf", ROOT, "/usr/local/lib/neo/update"]);
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
			const r = install(`${remote}/a`, ...FLAGS);
			if (r.status !== 0)
				throw new Error(`install.sh failed (${r.status}): ${r.err}\n${r.out}`);
			api = new Api();
			api.signIn(r.out, PASSWORD);
			await api.waitHealthy();
			// No look at GitHub from a test (the first one is due ten minutes after the start).
			api.do("neoUpdate.setAutoCheck", { autoCheck: false });
			// The dev target's trust: one key for every channel, and one that may sign nightly builds only (the shipped folder).
			putPublicKey(key, HOST_KEY_DIR, "test-host");
			putPublicKey(nightlyKey, NIGHTLY_KEY_DIR, "test-nightly");
			// Stands for a machine or a terminal session: a unit of its own that no update may stop.
			ok(["systemd-run", `--unit=${SURVIVOR}`, "--collect", "sleep", "100000"]);
		}, 30 * 60_000);

		afterAll(() => {
			run(["systemctl", "stop", SURVIVOR, "neo-update.service"]);
			run(["systemctl", "reset-failed", "neo-update.service"]);
			removePublicKey(HOST_KEY_DIR, "test-host");
			removePublicKey(NIGHTLY_KEY_DIR, "test-nightly");
			removeNeoHost({ remote, work });
			run(["rm", "-rf", ROOT, "/usr/local/lib/neo/update"]);
		}, 5 * 60_000);

		it("starts on a real host: stage 78 made root's folder, the scripts, the keys and the recovery unit; neo trusts the test key", () => {
			const s = state();
			expect(s.available).toBe(true);
			expect(s.runningVersion).toBe(v1);
			expect(s.releases.map((r) => r.version)).toEqual([v1]);
			expect(s.pending).toBeNull();
			expect(s.rollback).toBeNull();
			// root's folder neo cannot write, with kept/ inside; the helper may write there
			expect(sh(`stat -c '%a %U:%G' ${ROOT}`).trim()).toBe("755 root:root");
			expect(sh(`stat -c '%a %U:%G' ${ROOT}/kept`).trim()).toBe(
				"755 root:root",
			);
			expect(run(["touch", `${ROOT}/x`], "neo").status).not.toBe(0);
			expect(
				sh("ls /usr/local/lib/neo/update").trim().split("\n").sort(),
			).toEqual([
				"cli.sh",
				"keys",
				"keys.sh",
				"lib.sh",
				"recover.sh",
				"rollback.sh",
				"run.sh",
			]);
			// the shipped keys: root-owned, nothing writable by others, nothing from the dev target in them
			expect(
				sh("stat -c '%a %U:%G' /usr/local/lib/neo/update/keys").trim(),
			).toBe("755 root:root");
			expect(
				sh(
					"find /usr/local/lib/neo/update/keys ! -user root -o -perm /022 | wc -l",
				).trim(),
			).toBe("0");
			// the recovery unit: enabled, and ordered before neo.service so that it runs before neod starts
			expect(
				run([
					"systemctl",
					"is-enabled",
					"neo-update-recover.service",
				]).out.trim(),
			).toBe("enabled");
			expect(
				sh("systemctl show -p Before --value neo-update-recover.service"),
			).toContain("neo.service");
			expect(sh("systemctl is-active neo-helper.socket").trim()).toBe("active");
			// the keys neo shows and `sudo neo update keys` lists: the shipped ones and the test key from the host folder
			const host = s.feed.keys.filter((k) => k.where === "host");
			expect(host.map((k) => k.id)).toContain(key.keyId);
			const cli = ok(["neo", "update", "keys"]);
			expect(cli).toMatch(new RegExp(`^${key.keyId} test-host any host$`, "m"));
			expect(cli).toMatch(/ any release$/m);
		});

		it("refuses at upload, before anything is unpacked: another key, a key of the wrong scope, a comment of another channel, a cut signature, a changed archive", () => {
			const facts: BuildFacts = {
				version: testVersion(1),
				arch: ARCH,
				sha256: "0".repeat(64),
				size: 1024,
				unpackedBytes: 4 * MIB,
				migrations: state().runningMigrations,
			};
			const name = `neo-${facts.version}-linux-${ARCH}.tar.gz`;
			const small = smallFile(name);
			const refusal = (signed: { manifest: string; signature: string }) => {
				const answer = finish(send(small, name), signed);
				expect(state().pending).toBeNull();
				expect(state().upload).toBeNull();
				return answer.error?.message ?? "";
			};

			// a key this host does not trust
			expect(refusal(signManifest(facts, { key: stranger }))).toMatch(
				/does not trust/,
			);
			// a key that is trusted for nightly builds only, on a build of another channel
			expect(refusal(signManifest(facts, { key: nightlyKey }))).toMatch(
				/may not sign/,
			);
			// a signature made for another channel's comment
			expect(
				refusal(
					signManifest(facts, {
						key,
						comment: `neo-release format=1 channel=beta version=${facts.version} arch=${ARCH} file=${name}`,
					}),
				),
			).toMatch(/signed comment/);
			// a signature cut off
			const good = signManifest(facts, { key });
			expect(
				refusal({
					...good,
					signature: good.signature.slice(
						0,
						good.signature.indexOf("\n") + 800,
					),
				}),
			).toMatch(/expected form/);
			// an archive that is not the one the (rightly signed) manifest describes
			const changed = signManifest(
				{ ...facts, sha256: "a".repeat(64) },
				{ key },
			);
			expect(refusal(changed)).toMatch(/does not match its manifest/);
			expectUntouched();
		});

		it(
			"uploads a signed build: the preview names its version, channel and the key that signed it",
			() => {
				b2 = makeBuild(
					2,
					// one migration more than the running release: its journal and its file
					EXTRA_MIGRATION,
				);
				const summary = stage(b2);
				expect(summary.version).toBe(b2.version);
				expect(summary.arch).toBe(ARCH);
				expect(summary.channel).toBe("local");
				expect(summary.keyId).toBe(key.keyId);
				expect(summary.source).toBe("upload");
				expect(summary.runningVersion).toBe(v1);
				expect(state().pending?.version).toBe(b2.version);
				// the go needs the exact version
				expect(
					api.mutate("neoUpdate.install", { confirm: "nope" }).error?.message,
				).toMatch(/Type the version/);
				expect(state().active).toBeNull();
			},
			25 * 60_000,
		);

		it(
			"the root helper refuses on its own what neo let through: another key's signature, and an archive that changed after the check; nothing is unpacked",
			async () => {
				const goodSignature = signManifest(b2.facts, { key });
				const pending = `${PENDING}/pending.tar.gz`;
				const refused = async (what: string) => {
					const result = await update(b2.version, 6);
					expect(result.state, `${what}: ${result.message ?? ""}`).toBe(
						"failed",
					);
					expectUntouched();
					// neo's own check ran before the helper's: the pending files are still there for another go
					expect(state().pending?.version).toBe(b2.version);
				};

				// 1. the signature file replaced by one of a key the host does not trust (same manifest, same comment)
				replacePending(
					"pending.manifest.json.minisig2",
					signManifest(b2.facts, { key: stranger }).signature,
				);
				await refused("stranger's signature");

				// 2. the good signature back, and one byte of the archive changed behind neo's back
				replacePending(
					"pending.manifest.json.minisig2",
					goodSignature.signature,
				);
				const was = flipByte(pending, 4096);
				await refused("changed archive");

				// 3. the byte back: the same files are good again (the next test installs them)
				writeByte(pending, 4096, was);
				expect(sh(`sha256sum ${pending}`).split(" ")[0]).toBe(b2.facts.sha256);
			},
			25 * 60_000,
		);

		it(
			"updates: asks for the typed version, runs in its own unit, and neo and the survivor come through; the keys, kept build and highest version are written",
			async () => {
				const survivor = survivorPid();
				const pid = mainPid();
				expect(state().pending?.version).toBe(b2.version);

				const done = await update(b2.version);
				expect(done.state, done.message ?? "").toBe("succeeded");
				expect(done.fromVersion).toBe(v1);
				expect(done.toVersion).toBe(b2.version);
				expect(done.source).toBe("upload");
				expect(done.channel).toBe("local");
				expect(done.signedBy).toBe(key.keyId);
				const s = state();
				expect(s.runningVersion).toBe(b2.version);
				expect(s.runningMigrations).toBe(b2.facts.migrations);
				expect(s.pending).toBeNull();
				expect(current()).toBe(`releases/${b2.version}`);
				expect(mainPid()).not.toBe(pid);
				expect(survivorPid()).toBe(survivor);
				expect(survivorPid()).not.toBe("0");
				// the database copy of the old release: 0600, owned by neo, and the unpacked release is gone
				expect(
					sh(`stat -c '%a %U' /var/lib/neo/backups/pre-update-${v1}.db`).trim(),
				).toBe("600 neo");
				expect(exists(`${ROOT}/staged`)).toBe(false);
				// the installer's records: the highest version, the three signed files of the build, the status
				expect(highest()).toBe(b2.version);
				expect(sh(`ls ${ROOT}/kept`).trim()).toBe(b2.version);
				expect(
					sh(`ls ${ROOT}/kept/${b2.version}`).trim().split("\n"),
				).toHaveLength(3);
				expect(sh(`stat -c '%a %U:%G' ${ROOT}/kept/${b2.version}`).trim()).toBe(
					"755 root:root",
				);
				expect(statusFile()).toMatchObject({
					kind: "update",
					state: "succeeded",
				});
				// stage 78 ran inside the run: the shipped folder is the release's own again (the nightly test key is gone), and the
				// dev target's folder, which no installer touches, still has its key
				expect(exists(`${NIGHTLY_KEY_DIR}/test-nightly.pub`)).toBe(false);
				expect(exists(`${HOST_KEY_DIR}/test-host.pub`)).toBe(true);
				expect(ok(["neo", "update", "keys"])).toMatch(
					new RegExp(`^${key.keyId} test-host any host$`, "m"),
				);
				const log = api.query<{ lines: string[] }>("neoUpdate.log", {
					id: done.id,
				});
				expect(log.lines.length).toBeGreaterThan(0);
				expect(
					api.query<Run[]>("neoUpdate.history").map((r) => r.toVersion),
				).toContain(b2.version);
				expect(ok(["curl", "-fsS", "http://127.0.0.1:8080/healthz"])).toContain(
					"ok",
				);
			},
			25 * 60_000,
		);

		it(
			"undoes an update by itself: a build that never comes up ends rolled-back, on the release that ran before",
			async () => {
				const bad = makeBuild(
					3,
					// the same journal as v2 (an update may not have fewer migrations), and a server that stops at once
					`${EXTRA_MIGRATION} && sed -i '1i process.exit(3);' neo/app/dist/main.js`,
				);
				expect(bad.facts.migrations).toBe(b2.facts.migrations);
				stage(bad);
				const survivor = survivorPid();
				const done = await update(bad.version, 15);
				expect(done.state, done.message ?? "").toBe("rolled-back");
				expect(done.reason ?? "").not.toBe("");
				expect(done.toVersion).toBe(bad.version);
				await api.waitHealthy(120_000);
				expect(current()).toBe(`releases/${b2.version}`);
				expect(state().runningVersion).toBe(b2.version);
				expect(sh("systemctl is-active neo.service").trim()).toBe("active");
				expect(statusFile()).toMatchObject({ state: "rolled-back" });
				// the build that did not come up is not the highest one, and its files are not kept for the second box
				expect(highest()).toBe(b2.version);
				expect(sh(`ls ${ROOT}/kept`).trim()).toBe(b2.version);
				expect(survivorPid()).toBe(survivor);
				expect(state().active).toBeNull();
			},
			40 * 60_000,
		);

		it(
			"rolls back by hand: refused without the database copy when the old release has fewer migrations, then with it",
			async () => {
				const s = state();
				expect(s.rollback?.version).toBe(v1);
				expect(s.rollback?.needsDatabaseCopy).toBe(true);
				expect(s.rollback?.dbCopy).toBe(`pre-update-${v1}.db`);
				const refused = api.mutate("neoUpdate.rollback", {
					confirm: v1,
					restoreDatabase: false,
				});
				expect(refused.error?.message).toMatch(/cannot read this database/);
				expect(state().active).toBeNull();
				expect(current()).toBe(`releases/${b2.version}`);

				const survivor = survivorPid();
				const started = api.do<Run>("neoUpdate.rollback", {
					confirm: v1,
					restoreDatabase: true,
				});
				expect(started.kind).toBe("rollback");
				// The database of the old release comes back, and with it a history that does not know this run: the result is
				// read from the status file of the unit, which is the one record that survives.
				await waitFor(
					"the status file to say the rollback succeeded",
					() => {
						const file = statusFile();
						return file.kind === "rollback" && file.state === "succeeded";
					},
					12 * 60_000,
					2000,
				);
				await unitGone();
				expect(current()).toBe(`releases/${v1}`);
				await api.waitHealthy();
				// everybody is signed out in the copy that came back: the browser signs in and is approved again
				expect(tryState()).toBeNull();
				api.login(PASSWORD);
				expect(state()).toMatchObject({ runningVersion: v1, active: null });
				expect(survivorPid()).toBe(survivor);
				// the database that was replaced is kept
				expect(
					sh(
						`stat -c '%a' /var/lib/neo/backups/pre-rollback-${b2.version}.db`,
					).trim(),
				).toBe("600");
				// the release that was left stays installed: uploading it again is refused with the way back
				expect(state().releases.map((r) => r.version)).toContain(b2.version);
				// a rollback does not lower what the host has seen: the highest version stays
				expect(highest()).toBe(b2.version);
			},
			25 * 60_000,
		);

		it("the recovery unit at boot: a run that was cut off before the switch ends failed and changes nothing", () => {
			const cut = testVersion(7);
			const status = {
				runId: "0123456789abcdef",
				kind: "update",
				state: "running",
				exitCode: null,
				version: cut,
				message: null,
				at: Date.now(),
				from: v1,
				fromMigrations: 1,
				toMigrations: 1,
				channel: "local",
				keyId: key.keyId,
			};
			sh(
				`printf '%s\\n' '${JSON.stringify(status)}' > ${ROOT}/status.json && chown root:root ${ROOT}/status.json && chmod 0644 ${ROOT}/status.json`,
			);
			ok(["systemctl", "start", "neo-update-recover.service"]);
			expect(statusFile()).toMatchObject({ kind: "update", state: "failed" });
			expect(current()).toBe(`releases/${v1}`);
			expect(exists(`/opt/neo/releases/${cut}`)).toBe(false);
			expect(sh("systemctl is-active neo.service").trim()).toBe("active");
			// a status that says succeeded is left alone
			sh(
				`printf '%s\\n' '${JSON.stringify({ ...status, state: "succeeded" })}' > ${ROOT}/status.json`,
			);
			ok(["systemctl", "start", "neo-update-recover.service"]);
			expect(statusFile().state).toBe("succeeded");
		});
	},
);
