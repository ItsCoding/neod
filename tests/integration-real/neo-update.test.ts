import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { releaseTarGz } from "../../apps/server/src/updates/fixtures.js";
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
} from "./helpers.js";
import { PASSWORD, removeNeoHost } from "./neo-host.js";
import { Api, ORIGIN, waitFor } from "./vm-api.js";

// Settings > Updates > neo on a real systemd host (the dev target): the release is uploaded in chunks with its SHA-256, checked,
// installed by the root installer in the transient unit `neo-update` (which outlives neo's restart), and rolled back.
// Every release here is a copy of the real one under another VERSION, so the installer has everything it needs.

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

interface Summary {
	version: string;
	arch: string;
	migrations: number;
	runningVersion: string;
	sha256: string;
}
interface Run {
	id: string;
	kind: string;
	state: string;
	fromVersion: string;
	toVersion: string;
	dbCopy: string | null;
	message: string | null;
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
}

describe.skipIf(process.env.NEO_DEV_TARGET !== "1")(
	"neo updates itself (Settings > Updates > neo)",
	() => {
		let work = "";
		let v1 = "";
		let api = new Api();
		const versions: string[] = [];

		const version = (n: number) => `${v1}-t${n}`;
		const fileOf = (v: string, arch = "arm64") =>
			`${remote}/neo-${v}-linux-${arch}.tar.gz`;
		const state = () => api.query<State>("neoUpdate.get");
		const tryState = (): State | null => {
			try {
				return state();
			} catch {
				return null;
			}
		};
		const current = () => sh("readlink /opt/neo/current").trim();
		const mainPid = () =>
			ok([
				"systemctl",
				"show",
				"neo.service",
				"--property",
				"MainPID",
				"--value",
			]).trim();
		const survivorPid = () =>
			ok([
				"systemctl",
				"show",
				SURVIVOR,
				"--property",
				"MainPID",
				"--value",
			]).trim();
		const releaseDirs = () =>
			sh("ls /opt/neo/releases").trim().split("\n").filter(Boolean);
		const copies = () =>
			sh("ls /var/lib/neo/backups 2>/dev/null | grep '^pre-update-' || true")
				.trim()
				.split("\n")
				.filter(Boolean);

		/** A copy of the installed release under another version; `edit` is a shell snippet run in its folder (`neo/...`). */
		function makeRelease(n: number, edit = "true") {
			const v = version(n);
			const dir = `${remote}/r${n}`;
			sh(
				[
					`rm -rf ${dir}`,
					`cp -a ${remote}/a ${dir}`,
					`echo ${v} > ${dir}/neo/VERSION`,
					`jq '.version="${v}"' ${dir}/neo/app/package.json > ${dir}/pkg.json`,
					`mv ${dir}/pkg.json ${dir}/neo/app/package.json`,
					`cd ${dir} && ${edit}`,
					`tar -czf ${fileOf(v)} -C ${dir} neo`,
					`rm -rf ${dir}`,
				].join(" && "),
			);
			versions.push(v);
			return v;
		}

		const shaOf = (path: string) =>
			sh(`sha256sum ${path}`).split(" ")[0] as string;

		/** Uploads `path` the way the web app does (begin, PUT chunks with offsets, finish) and returns finish's answer. */
		function upload(path: string, sums?: string) {
			const name = path.split("/").at(-1) as string;
			const size = Number(sh(`stat -c %s ${path}`));
			const begun = api.do<{ uploadId: string; chunkBytes: number }>(
				"neoUpdate.upload.begin",
				{ fileName: name, sizeBytes: size },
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
			return api.mutate("neoUpdate.upload.finish", {
				uploadId: begun.uploadId,
				sums: sums ?? `${shaOf(path)}  ${name}`,
			}) as {
				result?: { data: Summary };
				error?: { message: string };
			};
		}

		/** Uploads a release that must be accepted and returns its preview. */
		function stage(path: string): Summary {
			const answer = upload(path);
			if (answer.error)
				throw new Error(`upload refused: ${answer.error.message}`);
			return answer.result?.data as Summary;
		}

		/** Starts the run and waits until neo has closed it (neo restarts in the middle: the polls fail for a while). */
		async function finishRun(start: () => Run, minutes = 12): Promise<Run> {
			const started = start();
			expect(["preparing", "running"]).toContain(started.state);
			const done = await waitFor(
				`run ${started.id} to end`,
				() => {
					const s = tryState();
					return s && !s.active && s.last?.id === started.id ? s.last : null;
				},
				minutes * 60_000,
				2000,
			);
			return done;
		}

		const update = (v: string, minutes?: number) =>
			finishRun(
				() => api.do<Run>("neoUpdate.install", { confirm: v }),
				minutes,
			);

		beforeAll(async () => {
			v1 = releaseVersion();
			work = mkdtempSync(join(tmpdir(), "neo-update-real-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			removeNeo();
			// The install below is --skip-gateway: a gateway an earlier file left (the uninstaller keeps Caddy) fails its verify.sh.
			removeGateway();
			run(["rm", "-rf", "/var/lib/neo-update", "/usr/local/lib/neo/update"]);
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
			const r = install(`${remote}/a`, ...FLAGS);
			if (r.status !== 0)
				throw new Error(`install.sh failed (${r.status}): ${r.err}\n${r.out}`);
			api = new Api();
			api.signIn(r.out, PASSWORD);
			await api.waitHealthy();
			// Stands for a machine or a terminal session: a unit of its own that no update may stop.
			ok(["systemd-run", `--unit=${SURVIVOR}`, "--collect", "sleep", "100000"]);
		}, 30 * 60_000);

		afterAll(() => {
			run(["systemctl", "stop", SURVIVOR, "neo-update.service"]);
			run(["systemctl", "reset-failed", "neo-update.service"]);
			removeNeoHost({ remote, work });
			run(["rm", "-rf", "/var/lib/neo-update", "/usr/local/lib/neo/update"]);
		}, 5 * 60_000);

		it("starts on a real host: available, one release, nothing pending", () => {
			const s = state();
			expect(s.available).toBe(true);
			expect(s.runningVersion).toBe(v1);
			expect(s.releases.map((r) => r.version)).toEqual([v1]);
			expect(s.pending).toBeNull();
			expect(s.rollback).toBeNull();
			// stage 78 and the sandbox: root's folder neo cannot write, the three scripts, the helper may write there
			expect(sh("stat -c '%a %U:%G' /var/lib/neo-update").trim()).toBe(
				"755 root:root",
			);
			expect(
				sh("ls /usr/local/lib/neo/update").trim().split("\n").sort(),
			).toEqual(["lib.sh", "rollback.sh", "run.sh"]);
			expect(run(["touch", "/var/lib/neo-update/x"], "neo").status).not.toBe(0);
			expect(sh("systemctl is-active neo-helper.socket").trim()).toBe("active");
		});

		it(
			"refuses a release that is hostile, cut off, wrongly summed, for another architecture, or the one that runs",
			() => {
				// 1. a name that leaves the folder
				writeFileSync(
					join(work, "hostile.tar.gz"),
					releaseTarGz({
						version: "hostile",
						arch: "arm64",
						extra: [{ name: "neo/../../escape.txt", content: "x" }],
					}),
				);
				const hostile = `${remote}/neo-hostile-linux-arm64.tar.gz`;
				execFileSync("docker", [
					"cp",
					join(work, "hostile.tar.gz"),
					`${container}:${hostile}`,
				]);
				const h = upload(hostile);
				expect(h.error, "hostile").toBeDefined();
				expect(run(["test", "-e", "/var/lib/escape.txt"]).status).not.toBe(0);
				expect(run(["test", "-e", "/escape.txt"]).status).not.toBe(0);

				// 2. a cut-off file with the right sum of what arrived
				const good = makeRelease(2);
				const cut = `${remote}/neo-cut-linux-arm64.tar.gz`;
				sh(`head -c ${3 * MIB} ${fileOf(good)} > ${cut}`);
				expect(upload(cut).error, "cut off").toBeDefined();

				// 3. a wrong checksum for a good file
				const wrong = upload(
					fileOf(good),
					`${"0".repeat(64)}  neo-${good}-linux-arm64.tar.gz`,
				);
				expect(wrong.error?.message).toMatch(/SHA-256/);

				// 4. the other architecture: the bundled Node is the one of the other CPU
				const other = makeRelease(
					3,
					"cd neo/node && mv node-v*-linux-arm64.tar.xz node-v26.15.0-linux-x64.tar.xz",
				);
				expect(upload(fileOf(other)).error?.message).toMatch(/amd64|arm64/);

				// 5. the version that is running
				const sameDir = `${remote}/same`;
				sh(
					`rm -rf ${sameDir} && mkdir ${sameDir} && tar -xzf ${fileOf(good)} -C ${sameDir} && echo ${v1} > ${sameDir}/neo/VERSION && tar -czf ${remote}/neo-${v1}-linux-arm64.tar.gz -C ${sameDir} neo && rm -rf ${sameDir}`,
				);
				expect(
					upload(`${remote}/neo-${v1}-linux-arm64.tar.gz`).error?.message,
				).toMatch(/running now/);

				// nothing waits, nothing is unpacked, the host runs what it ran
				expect(state().pending).toBeNull();
				expect(
					run(["test", "-e", "/var/lib/neo-update/staged"]).status,
				).not.toBe(0);
				expect(
					api.mutate("neoUpdate.install", { confirm: good }).error?.message,
				).toMatch(/no uploaded release/);
				expect(current()).toBe(`releases/${v1}`);
			},
			15 * 60_000,
		);

		it(
			"updates: checks, asks for the typed version, runs in its own unit, and neo and the survivor come through",
			async () => {
				const v2 = makeRelease(
					4,
					// one migration more than the running release: its journal and its file
					[
						'jq \'.entries += [{idx: (.entries|length), version: "6", when: 4102444800000, tag: "0099_test_extra", breakpoints: true}]\' neo/app/drizzle/meta/_journal.json > j.json',
						"mv j.json neo/app/drizzle/meta/_journal.json",
						"echo 'CREATE TABLE IF NOT EXISTS neo_update_test_extra (id integer);' > neo/app/drizzle/0099_test_extra.sql",
					].join(" && "),
				);
				const survivor = survivorPid();
				const pid = mainPid();
				const summary = stage(fileOf(v2));
				expect(summary.version).toBe(v2);
				expect(summary.arch).toBe("arm64");
				expect(summary.runningVersion).toBe(v1);
				expect(state().pending?.version).toBe(v2);
				// the go needs the exact version
				expect(
					api.mutate("neoUpdate.install", { confirm: "nope" }).error?.message,
				).toMatch(/Type the version/);
				expect(state().active).toBeNull();

				const done = await update(v2);
				expect(done.state, done.message ?? "").toBe("succeeded");
				expect(done.fromVersion).toBe(v1);
				expect(done.toVersion).toBe(v2);
				const s = state();
				expect(s.runningVersion).toBe(v2);
				expect(s.pending).toBeNull();
				expect(current()).toBe(`releases/${v2}`);
				expect(mainPid()).not.toBe(pid);
				expect(survivorPid()).toBe(survivor);
				expect(survivorPid()).not.toBe("0");
				// the database copy of the old release: 0600, owned by neo, and the unpacked release is gone
				expect(
					sh(`stat -c '%a %U' /var/lib/neo/backups/pre-update-${v1}.db`).trim(),
				).toBe("600 neo");
				expect(
					run(["test", "-e", "/var/lib/neo-update/staged"]).status,
				).not.toBe(0);
				const log = api.query<{ lines: string[] }>("neoUpdate.log", {
					id: done.id,
				});
				expect(log.lines.length).toBeGreaterThan(0);
				expect(
					api.query<Run[]>("neoUpdate.history").map((r) => r.toVersion),
				).toContain(v2);
				expect(ok(["curl", "-fsS", "http://127.0.0.1:8080/healthz"])).toContain(
					"ok",
				);
			},
			25 * 60_000,
		);

		it(
			"rolls back: refused without the database copy when the old release has fewer migrations, then with it",
			async () => {
				const v2 = version(4);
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
				expect(current()).toBe(`releases/${v2}`);

				const survivor = survivorPid();
				const started = api.do<Run>("neoUpdate.rollback", {
					confirm: v1,
					restoreDatabase: true,
				});
				expect(started.kind).toBe("rollback");
				// The database of the old release comes back, and with it a history that does not know this run: the result is
				// read from the status file of the unit, which is the one record that survives.
				await waitFor(
					"the old release to run",
					() => {
						const s = tryState();
						return s && s.runningVersion === v1 && !s.active ? s : null;
					},
					12 * 60_000,
					2000,
				);
				const status = await waitFor(
					"the status file to say succeeded",
					() => {
						const read = JSON.parse(
							sh("cat /var/lib/neo-update/status.json"),
						) as { runId: string; kind: string; state: string };
						return read.state === "succeeded" ? read : null;
					},
					120_000,
					2000,
				);
				expect(status).toMatchObject({
					kind: "rollback",
					state: "succeeded",
				});
				expect(current()).toBe(`releases/${v1}`);
				expect(survivorPid()).toBe(survivor);
				// the database that was replaced is kept
				expect(
					sh(`stat -c '%a' /var/lib/neo/backups/pre-rollback-${v2}.db`).trim(),
				).toBe("600");
				// the release that was left stays installed: uploading it again is refused with the way back
				expect(state().releases.map((r) => r.version)).toContain(v2);
			},
			25 * 60_000,
		);

		it(
			"rolls back without the copy when the migrations are the same, and then has no earlier release to offer",
			async () => {
				const v3 = makeRelease(5);
				stage(fileOf(v3));
				const done = await update(v3);
				expect(done.state, done.message ?? "").toBe("succeeded");
				const s = state();
				expect(s.rollback?.version).toBe(v1);
				expect(s.rollback?.needsDatabaseCopy).toBe(false);
				const back = await finishRun(() =>
					api.do<Run>("neoUpdate.rollback", {
						confirm: v1,
						restoreDatabase: false,
					}),
				);
				expect(back.state, back.message ?? "").toBe("succeeded");
				expect(state().runningVersion).toBe(v1);
				expect(current()).toBe(`releases/${v1}`);
				// a rollback is not rolled back: there is nothing to offer until the next update
				expect(state().rollback).toBeNull();
			},
			25 * 60_000,
		);

		it(
			"keeps three releases and three database copies, and a failing installer ends as failed with neo running",
			async () => {
				for (const n of [6, 7, 8]) {
					const v = makeRelease(n);
					stage(fileOf(v));
					const done = await update(v);
					expect(done.state, `${v}: ${done.message ?? ""}`).toBe("succeeded");
				}
				// the newest three by activation time stay, the running one among them
				const dirs = releaseDirs();
				expect(dirs).toHaveLength(3);
				expect(dirs).toContain(version(8));
				expect(dirs).not.toContain(version(4));
				expect(current()).toBe(`releases/${version(8)}`);

				// a stage that fails after the release is in place
				const bad = makeRelease(
					9,
					"printf '%s\\n' 'echo boom-marker >&2' 'exit 1' > neo/install/stages/95-boom.sh",
				);
				stage(fileOf(bad));
				const done = await update(bad);
				expect(done.state).toBe("failed");
				expect(done.message ?? "").toMatch(/exit code|failed/i);
				const log = api.query<{ lines: string[] }>("neoUpdate.log", {
					id: done.id,
				});
				expect(log.lines.join("\n")).toContain("boom-marker");
				// neo is running (the installer's stages 40 to 90 ran before the failing one) and no unit is left half done
				await api.waitHealthy();
				expect(sh("systemctl is-active neo.service").trim()).toBe("active");
				expect(state().active).toBeNull();
				expect(survivorPid()).not.toBe("0");

				// three database copies at most, the newest kept, the oldest gone
				const kept = copies();
				expect(kept).toHaveLength(3);
				expect(kept).toContain(`pre-update-${version(8)}.db`);
				expect(kept).not.toContain(`pre-update-${v1}.db`);
				for (const copy of kept)
					expect(sh(`stat -c '%a' /var/lib/neo/backups/${copy}`).trim()).toBe(
						"600",
					);
			},
			60 * 60_000,
		);

		it("the update unit is not left running; the folder holds status, log and the release of the run that failed", () => {
			run(["systemctl", "reset-failed", "neo-update.service"]);
			expect(
				run(["systemctl", "is-active", "neo-update.service"]).out.trim(),
			).not.toBe("active");
			const names = sh("ls /var/lib/neo-update").trim().split("\n").sort();
			// staged stays after a failed run (its log says what happened); the next stage replaces it
			expect(names).toEqual(["install.log", "staged", "status.json"]);
		});
	},
);
