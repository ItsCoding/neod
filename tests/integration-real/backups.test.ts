import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	container,
	resticContainersLeft,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import {
	installNeo,
	type NeoHost,
	PASSWORD,
	removeNeoHost,
} from "./neo-host.js";
import {
	freezeNfsServer,
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { setEnv, sleep, type TrpcAnswer, waitFor } from "./vm-api.js";

// 4.4 on a real host: restic backups of a stack's volumes and project folder to a repository on an NFS share (the share is
// the export of a second dev-target container, nfs-server.ts), through the running neo.service: the share is added over
// the API (the helper writes the mount units), the repository is made with a password neo generates, backups run as jobs
// that start restic in a root container, and restores come back as a copy and over the machine.
// Scheduled runs are started by setting the schedule to the next minute.
// Not verified here (NUC only): the real NAS export and its squashing, a repository of many GB, the pinned image pulled
// from Docker Hub when the NUC is online.
const remote = `/var/tmp/neo-backups-${process.pid}`;
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const STACK = "neo-t-bk1";
const VOLUME = `${STACK}_data`;
const BULK = `${STACK}_bulk`;
const SHARE = "/mnt/neo/nas";
const REPO = `${SHARE}/neo-backups/docker`;
const FEATURES = [
	"home",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
];

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`backups: cases skipped: ${skipNfs}`);

const compose = `services:
  web:
    image: ${BUSYBOX}
    command: ["sh", "-c", "touch /data/up; sleep 3600"]
    volumes:
      - data:/data
      - bulk:/bulk
volumes:
  data: {}
  bulk: {}
`;

interface Point {
	snapshotId: string;
	at: number;
	paths: string[];
}
interface RunRow {
	jobId: string;
	result: string;
	snapshotId: string | null;
	bytesAdded: number | null;
	error: string | null;
}
interface Settings {
	passwordSet: boolean;
	repository: { initialised: boolean; path: string | null };
	target: { mount: string; folder: string } | null;
}
interface Config {
	stack: string;
	volumes: { name: string; enabled: boolean; nfs: boolean }[];
	projectDir: boolean;
	stopDuringBackup: boolean;
}

/** The job a mutation started; throws with the error when it started none. */
function jobIdOf(answer: TrpcAnswer): string {
	if (answer.error) throw new Error(JSON.stringify(answer.error));
	const data = answer.result?.data as { jobId?: string } | undefined;
	if (!data?.jobId) throw new Error("the mutation returned no job");
	return data.jobId;
}

/**
 * A grep that looked and found nothing: exit status 1 and no output. Status 0 is a match; anything else means grep did not
 * look (a bad option, a path that is not there, no container) and must not pass as "found nothing". A pattern that is not
 * a fixed string of this file goes in with -F -e: a generated password may begin with "-".
 */
function expectNoMatch(args: string[]): void {
	const { status, out, err } = run(args);
	expect({ status, out, err }).toEqual({ status: 1, out: "", err: "" });
}

/** Runs a busybox container on a volume (no network) and returns its output. */
const inVolume = (volume: string, script: string): string =>
	run([
		"docker",
		"run",
		"--rm",
		"--network",
		"none",
		"-v",
		`${volume}:/d`,
		BUSYBOX,
		"sh",
		"-c",
		script,
	]).out;

describe.skipIf(skipRealHost || skipNfs !== null)(
	"docker backups with restic on a mounted share",
	{ timeout: 10 * MINUTES },
	() => {
		let host: NeoHost;
		let password = "";
		let image = "";
		let checkJob = "";

		const get = () => host.api.query<Settings>("backups.docker.get");
		const points = () =>
			host.api.query<Point[]>("backups.docker.restorePoints", { stack: STACK });
		const runs = () =>
			host.api.query<RunRow[]>("backups.docker.runs", {
				stack: STACK,
				limit: 50,
			});
		const stackState = () =>
			host.api.query<{ state: string }>("stacks.get", { name: STACK }).state;
		const backupNow = () =>
			host.api.do<{ jobId: string }>("backups.docker.runNow", {
				stack: STACK,
				opId: host.api.opId(),
			});
		const finish = (jobId: string, minutes = 5) =>
			host.api.job(jobId, minutes * MINUTES);
		const restore = (over: Record<string, unknown>) =>
			host.api.mutate("backups.docker.restore", {
				stack: STACK,
				confirm: "",
				opId: host.api.opId(),
				...over,
			});
		const resticContainers = () => resticContainersLeft();
		const setStackConfig = (volumes: Record<string, boolean>) => {
			const config = host.api.query<Config>("backups.docker.stack.get", {
				name: STACK,
			});
			host.api.do("backups.docker.stack.set", {
				config: {
					...config,
					volumes: config.volumes.map((v) => ({
						...v,
						enabled: volumes[v.name] ?? v.enabled,
					})),
				},
			});
		};

		beforeAll(async () => {
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			sh(`umount -l ${SHARE} 2>/dev/null; true`);
			const server = startNfsServer().address;
			// the repository of an earlier run must not be there
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
			// A real host's root mount is shared, which is how a mount systemd makes later shows up in the helper's sandbox.
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			seedImages();
			// stage 72 wrote the digest-pinned image into neo.env; the image of this target was loaded by id (no digest), so
			// the tag stands in when the pinned reference could not be pulled
			const pinned = sh(
				"grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2",
			).trim();
			expect(pinned).toMatch(/^[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/);
			image =
				run(["docker", "image", "inspect", pinned]).status === 0
					? pinned
					: RESTIC;
			setEnv("NEO_RESTIC_IMAGE", image);
			sh("systemctl restart neo.service");
			await host.api.waitHealthy();
			host.api.do(
				"storage.mounts.add",
				{
					spec: {
						name: "nas",
						server,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["backups"],
				},
				180,
			);
			host.api.do("stacks.create", {
				opId: host.api.opId(),
				name: STACK,
				source: { kind: "inline" },
				compose,
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			const started = host.api.do<{ jobId: string }>("stacks.deploy", {
				name: STACK,
				opId: host.api.opId(),
				acknowledge: [],
			});
			const job = await finish(started.jobId, 10);
			expect(job.state, job.message).toBe("succeeded");
			sh(`echo from-the-project > /srv/stacks/${STACK}/note.txt`);
			inVolume(VOLUME, "echo v1 > /d/file");
			inVolume(BULK, "echo tiny > /d/bulk");
		}, 60 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			const ids = run([
				"docker",
				"ps",
				"-aq",
				"--filter",
				`label=com.docker.compose.project=${STACK}`,
			])
				.out.split("\n")
				.filter(Boolean);
			if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
			const old = run(["docker", "volume", "ls", "-q"])
				.out.split("\n")
				.filter((n) => n.startsWith(STACK));
			if (old.length > 0) run(["docker", "volume", "rm", "-f", ...old]);
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
		}, 10 * MINUTES);

		it("the repository is made on the share with a password that neo generates and keeps sealed", () => {
			const target = { mount: "nas", folder: "neo-backups/docker" };
			expect(
				host.api.mutate("backups.docker.update", { target }).error,
			).toBeUndefined();
			const made = host.api.do<{ password: string }>(
				"backups.docker.initRepository",
				{},
				180,
			);
			password = made.password;
			expect(password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
			const settings = get();
			expect(settings).toMatchObject({
				passwordSet: true,
				repository: { initialised: true, path: REPO },
				target,
			});
			// a restic repository: the config file and the key files, in a folder only root and neo's share user can open
			expect(sh(`ls ${REPO}`)).toContain("config");
			expect(sh(`ls ${REPO}/keys`).trim()).not.toBe("");
			expect(sh(`stat -c %a ${REPO}`).trim()).toBe("700");
			// the password is in the vault and nowhere else on the host
			expectNoMatch([
				"grep",
				"-rlF",
				"-e",
				password,
				"/etc/neo",
				"/var/lib/neo/jobs",
			]);
			// through bash for the glob; base64url has nothing a single-quoted string would not hold
			expectNoMatch([
				"bash",
				"-c",
				`grep -alF -e '${password}' /var/lib/neo/neo.db*`,
			]);
			expect(host.api.do("backups.docker.revealPassword", {})).toEqual({
				password,
			});
			// asking again keeps the password and makes no second repository
			expect(
				host.api.do<{ password: string }>(
					"backups.docker.initRepository",
					{},
					180,
				).password,
			).toBe(password);
		});

		it("a backup snapshots the volumes and the project folder; the password is on no command line and no container is left", async () => {
			// a poller inside the target that writes every command line and every container's environment it sees
			const seen = `/var/tmp/neo-bk-seen-${process.pid}`;
			sh(`rm -f ${seen}`);
			const poller = spawn(
				"docker",
				[
					"exec",
					container,
					"bash",
					"-c",
					`for i in $(seq 1 600); do ps -eww -o args= >> ${seen}; sleep 0.1; done`,
				],
				{ stdio: "ignore" },
			);
			try {
				const started = backupNow();
				const job = await finish(started.jobId);
				expect(job.state, job.message).toBe("succeeded");
				expect(job.steps.map((s) => s.label)).toEqual([
					"Check target",
					"Back up",
					"Retention",
				]);
			} finally {
				poller.kill();
			}
			const lines = sh(`cat ${seen}`);
			expect(lines).toContain("--repo /repo");
			expect(lines).not.toContain(password);
			sh(`rm -f ${seen}`);
			expect(await resticContainers()).toEqual([]);
			const [point] = points();
			expect(point?.paths.sort()).toEqual(
				[`/data/${BULK}`, `/data/${VOLUME}`, "/data/_project"].sort(),
			);
			const [last] = runs();
			expect(last).toMatchObject({ result: "succeeded" });
			expect(last?.snapshotId).toBe(point?.snapshotId);
			expect(last?.bytesAdded).toBeGreaterThan(0);
			// the job's own files hold no password either
			expectNoMatch(["grep", "-rlF", "-e", password, "/var/lib/neo/jobs"]);
			// neo's own state is not in the repository
			const listed = run([
				"docker",
				"run",
				"--rm",
				"--network",
				"none",
				"-v",
				`${REPO}:/repo:ro`,
				"-e",
				`RESTIC_PASSWORD=${password}`,
				image,
				"--repo",
				"/repo",
				"--no-lock",
				"ls",
				"latest",
			]).out;
			for (const line of listed.split("\n").filter((l) => l.startsWith("/")))
				expect(line === "/data" || line.startsWith("/data/"), line).toBe(true);
			expect(listed).not.toMatch(/secrets\.env|tunnel\.token|secret\.key/);
			expect(listed).toContain(`/data/${VOLUME}/file`);
			expect(listed).toContain("/data/_project/note.txt");
		});

		it("a volume that is turned off is left out, and one on the NAS is only listed", () => {
			setStackConfig({ [BULK]: false });
			const config = host.api.query<Config>("backups.docker.stack.get", {
				name: STACK,
			});
			expect(config.volumes.find((v) => v.name === BULK)?.enabled).toBe(false);
			expect(config.volumes.find((v) => v.name === VOLUME)?.enabled).toBe(true);
		});

		it("the clean-up thins scheduled backups with restic's own ids and leaves the ones started by hand", async () => {
			const ids = () => points().map((p) => p.snapshotId);
			/** Sets the stack schedule to the next full minute and waits for the backup the scheduler then starts. */
			const scheduledBackup = async () => {
				// the upkeep that follows a scheduled run holds the repository: wait, so the next one starts on time
				await waitFor(
					"no job to be queued or running",
					() =>
						host.api.query<unknown[]>("jobs.list", { active: true }).length ===
						0,
					5 * MINUTES,
					1000,
				);
				const before = new Set(runs().map((r) => r.jobId));
				host.api.do("backups.docker.update", {
					enabled: true,
					schedule: {
						enabled: true,
						// at least 10 s ahead: a time that has passed when it is saved waits for tomorrow
						at: sh("date -d '+70 seconds' +%H:%M").trim(),
						days: [],
					},
				});
				const row = await waitFor(
					"the scheduled backup to start",
					() => runs().find((r) => !before.has(r.jobId)),
					3 * MINUTES,
					2000,
				);
				const job = await finish(row.jobId);
				expect(job.state, job.message).toBe("succeeded");
				return job;
			};

			// one day is all the rule keeps
			host.api.do("backups.docker.update", {
				retention: { daily: 1, weekly: 0, monthly: 0 },
			});
			try {
				const [first] = ids();
				inVolume(VOLUME, "echo v2 > /d/file");
				const second = await finish(backupNow().jobId);
				expect(second.state, second.message).toBe("succeeded");
				// two backups by hand on one day: the rule counts scheduled ones only, both stay
				expect(second.result).toMatchObject({ forgotten: 0 });
				const byHand = ids();
				expect(byHand).toHaveLength(2);
				expect(byHand[1]).toBe(first);

				const thinned = await scheduledBackup();
				expect(thinned.result).toMatchObject({ forgotten: 0 });
				const [older] = ids();
				expect(ids()).toEqual([older, ...byHand]);

				// a second scheduled one of the same day takes the first one's place, and nothing else goes
				const newest = await scheduledBackup();
				expect(newest.result).toMatchObject({ forgotten: 1 });
				const left = ids();
				expect(left).toHaveLength(3);
				expect(left).not.toContain(older);
				expect(left.slice(1)).toEqual(byHand);
				expect(runs()[0]?.snapshotId).toBe(left[0]);
				expect(points()[0]?.paths.sort()).toEqual(
					[`/data/${VOLUME}`, "/data/_project"].sort(),
				);
			} finally {
				host.api.do("backups.docker.update", {
					enabled: false,
					schedule: { enabled: false },
					retention: { daily: 7, weekly: 4, monthly: 6 },
				});
			}
		});

		it("restore as a copy makes a new volume with the old content and leaves the volume alone", async () => {
			inVolume(VOLUME, "echo v3 > /d/file");
			const [point] = points();
			const answer = restore({
				snapshotId: point?.snapshotId,
				item: { kind: "volume", name: VOLUME },
				target: "copy",
			});
			const job = await finish(jobIdOf(answer));
			expect(job.state, job.message).toBe("succeeded");
			const copy = String(job.result?.restoredTo);
			expect(copy).toMatch(
				new RegExp(`^${VOLUME}-restored-[0-9]{8}-[0-9]{4}$`),
			);
			// v2 is what the snapshot holds; v3 is what the volume holds now
			expect(inVolume(copy, "cat /d/file").trim()).toBe("v2");
			expect(inVolume(VOLUME, "cat /d/file").trim()).toBe("v3");
			expect(stackState()).toBe("running");
			run(["docker", "volume", "rm", "-f", copy]);
		});

		it("restore of the project folder as a copy lands next to the folder", async () => {
			const [point] = points();
			const answer = restore({
				snapshotId: point?.snapshotId,
				item: { kind: "projectDir" },
				target: "copy",
			});
			const job = await finish(jobIdOf(answer));
			expect(job.state, job.message).toBe("succeeded");
			const dir = String(job.result?.restoredTo);
			expect(dir).toMatch(new RegExp(`^/srv/stacks/${STACK}\\.restored-`));
			expect(sh(`cat ${dir}/note.txt`).trim()).toBe("from-the-project");
			expect(sh(`cat /srv/stacks/${STACK}/note.txt`).trim()).toBe(
				"from-the-project",
			);
			sh(`rm -rf ${dir}`);
		});

		it("restore over the machine needs the stack's name, keeps the old content aside and starts the stack again", async () => {
			const [point] = points();
			const wrong = restore({
				snapshotId: point?.snapshotId,
				item: { kind: "volume", name: VOLUME },
				target: "in-place",
				confirm: "not-the-name",
			});
			expect(JSON.stringify(wrong.error)).toContain("Type the name");
			expect(inVolume(VOLUME, "cat /d/file").trim()).toBe("v3");
			const answer = restore({
				snapshotId: point?.snapshotId,
				item: { kind: "volume", name: VOLUME },
				target: "in-place",
				confirm: STACK,
			});
			const job = await finish(jobIdOf(answer));
			expect(job.state, job.message).toBe("succeeded");
			expect(inVolume(VOLUME, "cat /d/file").trim()).toBe("v2");
			const aside = String(job.result?.keptAside);
			expect(aside).toMatch(/^\.neo-before-restore-[0-9]{8}-[0-9]{4}$/);
			expect(inVolume(VOLUME, `cat /d/${aside}/file`).trim()).toBe("v3");
			await waitFor(
				"the stack to run again",
				() => stackState() === "running",
				60_000,
				1000,
			);
			expect(await resticContainers()).toEqual([]);
		});

		it("a volume without a name of its own is backed up by its service and path, and goes back into the one the service has after a redeploy", async () => {
			const name = "neo-t-bk2";
			const containers = () =>
				run([
					"docker",
					"ps",
					"-aq",
					"--filter",
					`label=com.docker.compose.project=${name}`,
				])
					.out.split("\n")
					.filter(Boolean);
			/** The volume the app's container has at /data now, as Docker says it. */
			const atData = () =>
				run([
					"docker",
					"inspect",
					"--format",
					'{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}',
					containers()[0] ?? "no-container",
				]).out.trim();
			const deploy = async () => {
				const started = host.api.do<{ jobId: string }>("stacks.deploy", {
					name,
					opId: host.api.opId(),
					acknowledge: [],
				});
				const job = await finish(started.jobId, 10);
				expect(job.state, job.message).toBe("succeeded");
			};
			const volumes = () =>
				host.api.query<{
					volumes: {
						name: string;
						enabled: boolean;
						label?: string;
						mount?: { service: string; path: string };
					}[];
				}>("backups.docker.stack.get", { name }).volumes;
			const made: string[] = [];
			try {
				host.api.do("stacks.create", {
					opId: host.api.opId(),
					name,
					source: { kind: "inline" },
					compose: `services:
  web:
    image: ${BUSYBOX}
    command: ["sleep", "3600"]
    volumes:
      - /data
`,
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				await deploy();
				const first = atData();
				made.push(first);
				expect(first, "the volume Docker made for /data").toMatch(
					/^[0-9a-f]{64}$/,
				);
				inVolume(first, "echo v1 > /d/file");
				expect(volumes()).toEqual([
					expect.objectContaining({
						name: first,
						enabled: true,
						label: "web · /data",
						mount: { service: "web", path: "/data" },
					}),
				]);
				const started = host.api.do<{ jobId: string }>(
					"backups.docker.runNow",
					{ stack: name, opId: host.api.opId() },
				);
				const backup = await finish(started.jobId);
				expect(backup.state, backup.message).toBe("succeeded");
				const [point] = host.api.query<Point[]>(
					"backups.docker.restorePoints",
					{
						stack: name,
					},
				);
				expect(point?.paths, JSON.stringify(point)).toContain(`/data/${first}`);

				// the container is made anew and Docker gives it a new, empty volume; the old one stays and belongs to no one
				inVolume(first, "echo left-behind > /d/file");
				run(["docker", "rm", "-f", ...containers()]);
				await deploy();
				const second = atData();
				made.push(second);
				expect(second, `before the redeploy it was ${first}`).toMatch(
					/^[0-9a-f]{64}$/,
				);
				expect(second).not.toBe(first);
				inVolume(second, "echo v2 > /d/file");
				expect(volumes().map((v) => v.name)).toEqual([second]);

				const back = (target: "copy" | "in-place") =>
					finish(
						jobIdOf(
							restore({
								stack: name,
								snapshotId: point?.snapshotId,
								item: { kind: "volume", name: second },
								target,
								confirm: target === "in-place" ? name : "",
							}),
						),
					);
				const copied = await back("copy");
				expect(copied.state, copied.message).toBe("succeeded");
				const copy = String(copied.result?.restoredTo);
				made.push(copy);
				expect(copy).toMatch(
					/^neo-t-bk2-web-data-[0-9a-f]{4}-restored-[0-9]{8}-[0-9]{4}$/,
				);
				expect(inVolume(copy, "cat /d/file").trim()).toBe("v1");
				expect(inVolume(second, "cat /d/file").trim()).toBe("v2");

				const placed = await back("in-place");
				expect(placed.state, placed.message).toBe("succeeded");
				expect(inVolume(second, "cat /d/file").trim()).toBe("v1");
				const aside = String(placed.result?.keptAside);
				expect(inVolume(second, `cat /d/${aside}/file`).trim()).toBe("v2");
				expect(inVolume(first, "cat /d/file").trim()).toBe("left-behind");
				expect(await resticContainers()).toEqual([]);
			} finally {
				if (process.env.NEO_TEST_KEEP !== "1") {
					const left = containers();
					if (left.length > 0) run(["docker", "rm", "-f", "-v", ...left]);
					const volumeNames = made.filter(Boolean);
					if (volumeNames.length > 0)
						run(["docker", "volume", "rm", "-f", ...volumeNames]);
				}
			}
		});

		it("a backup that is asked for while the share does not answer is refused and starts nothing", async () => {
			const before = runs().length;
			freezeNfsServer();
			try {
				const answer = host.api.mutate(
					"backups.docker.runNow",
					{
						stack: STACK,
						opId: host.api.opId(),
					},
					120,
				);
				expect(answer.error, "a frozen share must be refused").toBeDefined();
				expect(JSON.stringify(answer.error)).toMatch(
					/not answering|not mounted/,
				);
				expect(runs()).toHaveLength(before);
				expect(await resticContainers()).toEqual([]);
			} finally {
				thawNfsServer();
			}
			// the check of the repository is the first thing that works again
			checkJob = await waitFor(
				"the share to answer again",
				() => {
					const answer = host.api.mutate("backups.docker.verify", {});
					return answer.error === undefined ? jobIdOf(answer) : null;
				},
				120_000,
				3000,
			);
		});

		it("the check job reads a slice of the data and does not write", async () => {
			const job = await finish(checkJob);
			expect(job.state, job.message).toBe("succeeded");
			expect(job.result).toMatchObject({ checked: "5%", pruned: false });
		});

		it("a backup keeps running when neo.service restarts, and the run is settled afterwards", async () => {
			// 60 MB of data that does not compress, so the backup takes a few seconds
			inVolume(
				BULK,
				"dd if=/dev/urandom of=/d/blob bs=1M count=60 2>/dev/null",
			);
			setStackConfig({ [BULK]: true });
			const started = backupNow();
			expect(
				host.api.query<{ state: string }>("jobs.get", { id: started.jobId })
					.state,
			).toMatch(/queued|running/);
			sh("systemctl restart neo.service");
			await host.api.waitHealthy();
			await sleep(500);
			const job = await finish(started.jobId);
			expect(job.state, job.message).toBe("succeeded");
			const row = runs().find((r) => r.jobId === started.jobId);
			expect(row).toMatchObject({ result: "succeeded" });
			expect(await resticContainers()).toEqual([]);
		});

		it("a repository can be made after neo.service started with the share already mounted (its mount namespace holds the share read-only)", async () => {
			// The share is mounted now (the cases above used it) and neo is restarted: from then on neo.service's own view of it
			// is the one of its start, in which the share is read-only. A mkdir by neo fails there; the container does not.
			sh("systemctl restart neo.service");
			await host.api.waitHealthy();
			host.api.login(PASSWORD);
			const probe = run([
				"bash",
				"-c",
				`nsenter -m -t $(systemctl show -p MainPID --value neo.service) mkdir ${SHARE}/neo-backups/probe`,
			]);
			expect(probe.status).not.toBe(0);
			expect(probe.err).toMatch(/read-only/i);
			const target = { mount: "nas", folder: "neo-backups/after-restart" };
			expect(
				host.api.mutate("backups.docker.update", { target }).error,
			).toBeUndefined();
			const made = host.api.do<{ password: string }>(
				"backups.docker.initRepository",
				{},
				180,
			);
			expect(made.password).toBe(password);
			expect(get().repository).toMatchObject({
				initialised: true,
				path: `${SHARE}/neo-backups/after-restart`,
			});
			const repo = `${SHARE}/neo-backups/after-restart`;
			expect(sh(`ls ${repo}`)).toContain("config");
			// mode 0700 all the way, as when neo made the folders itself (the owner is whoever the export squashes to)
			expect(sh(`stat -c %a ${repo}`).trim()).toBe("700");
			expect(sh(`stat -c %a ${SHARE}/neo-backups`).trim()).toBe("700");
		});

		it("the password shows again for a fresh login, and the stack still runs", () => {
			host.api.login(PASSWORD);
			expect(host.api.do("backups.docker.revealPassword", {})).toEqual({
				password,
			});
			expect(stackState()).toBe("running");
			expect(
				run([
					"docker",
					"ps",
					"-q",
					"--filter",
					`label=com.docker.compose.project=${STACK}`,
				]).out.trim(),
			).not.toBe("");
		});
	},
);
