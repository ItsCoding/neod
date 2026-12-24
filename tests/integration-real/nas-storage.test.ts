import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import { run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	freezeNfsServer,
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { setEnv, sleep, waitFor } from "./vm-api.js";

// 3.18 on a real host: NAS folders and NFS volumes of stacks, and what happens when the share is not there.
//
// The share is a real NFS mount: 2c's StorageService (through the root helper) mounts the export of a second dev-target
// container (nfs-server.ts), and Docker binds a folder of it or mounts a subfolder of it as an NFS volume. "The NAS is away"
// is the server stopped: the mount is `hard`, so every access to it hangs, which is how a switched-off NAS looks. Nothing
// in the cases below touches the mount while it hangs except neo's own checks (a `docker start` on it would block the
// daemon). Cases skip with the recorded reason when the Docker kernel has no NFS.
// NOT verified here (NUC only): the real NAS export and its squashing, Settings > Storage refusing to unmount a share
// in use through the web page (the refusal itself is unit-tested).

const remote = `/var/tmp/neo-nas-storage-${process.pid}`;
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const SHARE = "/mnt/neo/nas";
const STACK = "neo-t-nas1";
const VOLUME = "neo-t-nfsv";
const FEATURES = ["home", "docker", "settings", "settings.storage"];

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`nas-storage: cases skipped: ${skipNfs}`);

const compose = (command: string) =>
	`services:\n  web:\n    image: ${BUSYBOX}\n    command: ["sh", "-c", "${command}"]\n`;

const cleanShares = () =>
	sh(
		`for n in nas isoonly; do systemctl disable --now mnt-neo-$n.automount mnt-neo-$n.mount 2>/dev/null || true; umount -l /mnt/neo/$n 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-$n.mount /etc/systemd/system/mnt-neo-$n.automount; rmdir /mnt/neo/$n 2>/dev/null || true; done; systemctl daemon-reload; true`,
	);

describe.skipIf(skipRealHost || skipNfs !== null)(
	"NAS storage of stacks on a mounted share",
	{ timeout: 20 * MINUTES },
	() => {
		let host: NeoHost;
		let server = "";

		const stateOf = () =>
			host.api.query<{ state: string }>("stacks.get", { name: STACK }).state;
		const containerIds = () =>
			run([
				"docker",
				"ps",
				"-aq",
				"--filter",
				`label=com.docker.compose.project=${STACK}`,
			])
				.out.split("\n")
				.filter(Boolean);
		const deploy = (name = STACK) =>
			host.api.mutate("stacks.deploy", {
				name,
				opId: host.api.opId(),
				acknowledge: [],
			});
		const share = (name: string, purposes: string[]) =>
			host.api.do(
				"storage.mounts.add",
				{
					spec: {
						name,
						server,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes,
				},
				180,
			);

		beforeAll(async () => {
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			cleanShares();
			server = startNfsServer().address;
			onServer([
				"bash",
				"-c",
				`rm -rf ${NFS_EXPORT}/data ${NFS_EXPORT}/x ${NFS_EXPORT}/vol1 && mkdir -p ${NFS_EXPORT}/data ${NFS_EXPORT}/x ${NFS_EXPORT}/vol1 && chmod -R 0777 ${NFS_EXPORT}`,
			]);
			// A real host's root mount is shared, which is how a mount systemd makes later shows up in the helper's sandbox.
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			seedImages();
			setEnv("NEO_NAS_WATCH_MS", "1000");
			sh("systemctl restart neo.service");
			await host.api.waitHealthy();
			// two shares on the one export: the name and the purposes are what the cases tell apart
			share("nas", ["docker"]);
			share("isoonly", ["iso"]);
		}, 60 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			const ids = containerIds();
			if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
			run(["docker", "volume", "rm", "-f", VOLUME]);
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			if (host) removeNeoHost(host);
			cleanShares();
		}, 10 * MINUTES);

		it("a NAS folder added in the panel is read and written by the container", async () => {
			host.api.do("stacks.create", {
				opId: host.api.opId(),
				name: STACK,
				source: { kind: "inline" },
				compose: compose(
					"echo from-container > /data/from-container; sleep 3600",
				),
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			host.api.do("stacks.storage.addMount", {
				name: STACK,
				service: "web",
				kind: "nas",
				source: `${SHARE}/data`,
				target: "/data",
				readOnly: false,
			});
			const list = host.api.query<{
				mounts: { origin: string; kind: string; source: string }[];
			}>("stacks.storage.list", { name: STACK });
			expect(list.mounts).toMatchObject([
				{ origin: "neo", kind: "nas", source: `${SHARE}/data` },
			]);
			const started = host.api.do<{ jobId: string }>("stacks.deploy", {
				name: STACK,
				opId: host.api.opId(),
				acknowledge: [],
			});
			const job = await host.api.job(started.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			// the file is on the NFS server, written by the container through the mount
			await waitFor(
				"the container to write",
				() =>
					onServer([
						"cat",
						`${NFS_EXPORT}/data/from-container`,
					]).stdout.trim() === "from-container",
				30_000,
				500,
			);
			onServer([
				"bash",
				"-c",
				`echo from-server > ${NFS_EXPORT}/data/from-server`,
			]);
			const id = containerIds()[0] ?? "";
			await waitFor(
				"the container to see the server's file",
				() =>
					run(["docker", "exec", id, "cat", "/data/from-server"]).out.trim() ===
					"from-server",
				30_000,
				500,
			);
		});

		it("the generated override never creates the NAS folder on the local disk", () => {
			const id = host.api.query<{ id: string }>("stacks.get", {
				name: STACK,
			}).id;
			const override = sh(`cat /var/lib/neo/stacks/${id}/override.yaml`);
			expect(override).toContain(`source: ${SHARE}/data`);
			expect(override).toContain("create_host_path: false");
		});

		it("a share that Docker may not use (purpose iso) is refused for a compose bind", () => {
			host.api.do("stacks.create", {
				opId: host.api.opId(),
				name: "neo-t-nasiso",
				source: { kind: "inline" },
				compose: `services:\n  web:\n    image: ${BUSYBOX}\n    command: sleep 60\n    volumes:\n      - /mnt/neo/isoonly/x:/x\n`,
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			// the storage gate refuses it before a job exists
			const answer = host.api.mutate("stacks.deploy", {
				name: "neo-t-nasiso",
				opId: host.api.opId(),
				acknowledge: [],
			});
			expect(JSON.stringify(answer.error)).toContain(
				"nas-down: isoonly is not set up for Docker",
			);
			expect(
				run([
					"docker",
					"ps",
					"-aq",
					"--filter",
					"label=com.docker.compose.project=neo-t-nasiso",
				]).out.trim(),
			).toBe("");
		});

		it("with the server away the stack shows waiting-nas, a deploy and an up are refused nas-down, and nothing is made below the mount point", async () => {
			const id = containerIds()[0] ?? "";
			freezeNfsServer();
			// neo sees the share stall first; a container stopped while the share still answered would be started again by the
			// watch within its next pass (that is its job), long before the server is away
			await waitFor(
				"the share to stall",
				() =>
					host.api
						.query<{ spec: { name: string }; status: { state: string } }[]>(
							"storage.mounts.list",
						)
						.some((m) => m.spec.name === "nas" && m.status.state === "stalled"),
				90_000,
				2000,
			);
			run(["docker", "stop", id]);
			await waitFor(
				"waiting-nas",
				() => stateOf() === "waiting-nas",
				90_000,
				1000,
			);
			for (const call of [
				() => deploy(),
				() =>
					host.api.mutate("stacks.action", {
						name: STACK,
						action: "up",
						opId: host.api.opId(),
					}),
			]) {
				const answer = call();
				expect(JSON.stringify(answer.error)).toContain("nas-down");
			}
			// What lies below the mount point, seen without touching the hung mount: a non-recursive bind of / shows the
			// directory itself. Neither the share folder nor the NAS folder may have been made on the local disk.
			sh("mkdir -p /var/tmp/rootview && mount --bind / /var/tmp/rootview");
			try {
				expect(sh("ls -A /var/tmp/rootview/mnt/neo/nas | wc -l").trim()).toBe(
					"0",
				);
			} finally {
				sh("umount /var/tmp/rootview; rmdir /var/tmp/rootview; true");
			}
		});

		it("when the server is back the watch starts the waiting stack by itself", async () => {
			thawNfsServer();
			await waitFor(
				"the stack to run",
				() => stateOf() === "running",
				180_000,
				2000,
			);
			const id = containerIds()[0] ?? "";
			await waitFor(
				"the container to write again",
				() =>
					onServer([
						"cat",
						`${NFS_EXPORT}/data/from-container`,
					]).stdout.trim() === "from-container",
				30_000,
				500,
			);
			expect(
				run([
					"docker",
					"inspect",
					"--format",
					"{{.State.Running}}",
					id,
				]).out.trim(),
			).toBe("true");
		});

		it("a stack the owner stopped is not started when the share comes back", async () => {
			host.api.do("stacks.action", {
				name: STACK,
				action: "stop",
				opId: host.api.opId(),
			});
			await waitFor("stopped", () => stateOf() === "stopped", 60_000, 500);
			freezeNfsServer();
			await sleep(15_000);
			thawNfsServer();
			await sleep(30_000);
			expect(stateOf()).toBe("stopped");
		});

		it(
			"a stack whose folder lies on the share is built and started with Compose limited to that folder",
			async () => {
				const folder = `${NFS_EXPORT}/proj`;
				const written = onServer([
					"bash",
					"-c",
					[
						`rm -rf ${folder}`,
						`mkdir -p ${folder}/app`,
						`printf 'FROM ${BUSYBOX}\\nCOPY msg.txt /msg.txt\\n' > ${folder}/app/Dockerfile`,
						`printf 'from-the-share\\n' > ${folder}/app/msg.txt`,
						`printf 'GREETING=from-the-env-file\\n' > ${folder}/app.env`,
						`printf 'services:\\n  web:\\n    build: ./app\\n    image: localhost:5000/neo-test/pnas:1\\n    env_file: app.env\\n    command: ["sleep", "3600"]\\n' > ${folder}/compose.yaml`,
						`chmod -R 0777 ${folder}`,
					].join(" && "),
				]);
				expect(written.status, written.stderr).toBe(0);
				host.api.do("stacks.create", {
					opId: host.api.opId(),
					name: "neo-t-nasdir",
					source: {
						kind: "directory",
						path: `${SHARE}/proj`,
						composeFile: "compose.yaml",
					},
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				const started = host.api.do<{ jobId: string }>("stacks.deploy", {
					name: "neo-t-nasdir",
					opId: host.api.opId(),
					acknowledge: [],
				});
				const job = await host.api.job(started.jobId, 10 * MINUTES);
				// with all that Docker said, for a run that did not expect this
				const jobLog = (jobId: string) =>
					sh(`cat /var/lib/neo/jobs/${jobId}/log`);
				expect(
					job.state,
					job.state === "succeeded" ? job.message : jobLog(started.jobId),
				).toBe("succeeded");
				expect(jobLog(started.jobId)).toContain(
					"Compose may open only this stack's own folder and what it needs to run",
				);
				const id = sh(
					"docker ps -q --filter label=com.docker.compose.project=neo-t-nasdir",
				).trim();
				expect(run(["docker", "exec", id, "cat", "/msg.txt"]).out.trim()).toBe(
					"from-the-share",
				);
				expect(
					run(["docker", "exec", id, "printenv", "GREETING"]).out.trim(),
				).toBe("from-the-env-file");
				// the share's server is gone: the panel goes on answering, the folder gets no rule, and a stop still runs
				type Mounts = { spec: { name: string }; status: { state: string } }[];
				freezeNfsServer();
				try {
					await waitFor(
						"the panel to answer and to say that the share stalls",
						() => {
							try {
								return host.api
									.query<Mounts>("storage.mounts.list")
									.some(
										(m) =>
											m.spec.name === "nas" && m.status.state === "stalled",
									);
							} catch {
								// no answer at all: asked again until the deadline
								return false;
							}
						},
						90_000,
						2000,
					).catch((error: Error) => {
						throw new Error(
							`${error.message}\nwhat neod.service logged:\n${sh("journalctl -u neo.service -n 200 --no-pager")}`,
						);
					});
					// the stack's own pages answer too while its folder does not (`query` throws where the panel gives nothing)
					for (const page of [
						"stacks.get",
						"stacks.env.list",
						"stacks.storage.list",
					])
						host.api.query(page, { name: "neo-t-nasdir" });
					const stop = host.api.do<{ jobId: string }>("stacks.action", {
						name: "neo-t-nasdir",
						action: "stop",
						opId: host.api.opId(),
					});
					const stopped = await host.api.job(stop.jobId, 5 * MINUTES);
					expect(
						stopped.state,
						stopped.state === "succeeded"
							? stopped.message
							: jobLog(stop.jobId),
					).toBe("succeeded");
				} finally {
					thawNfsServer();
				}
				await waitFor(
					"the share to answer again",
					() =>
						host.api
							.query<Mounts>("storage.mounts.list")
							.every((m) => m.status.state !== "stalled"),
					180_000,
					2000,
				);
				run(["docker", "rm", "-f", "-v", id]);
			},
			20 * MINUTES,
		);

		// Needs a backup target and repository, which this file does not set up; the unit tests of the Docker backups cover it.
		it.todo(
			"a backup of a stack whose folder lies on a share that is gone fails with a sentence, and the backup pages answer",
		);

		it("an NFS volume of a share has exactly the fixed options and labels, and two containers share what one writes", () => {
			host.api.do("docker.volumes.create", {
				name: VOLUME,
				driver: "nfs",
				nfs: { mount: "nas", subdir: "vol1" },
			});
			const options = JSON.parse(
				run([
					"docker",
					"volume",
					"inspect",
					"--format",
					"{{json .Options}}",
					VOLUME,
				]).out,
			) as Record<string, string>;
			expect(options).toEqual({
				type: "nfs",
				o: `addr=${server},vers=3,rw,hard,timeo=150,retrans=3,noexec,nosuid,nodev,proto=tcp,nolock`,
				device: `:${NFS_EXPORT}/vol1`,
			});
			const labels = JSON.parse(
				run([
					"docker",
					"volume",
					"inspect",
					"--format",
					"{{json .Labels}}",
					VOLUME,
				]).out,
			) as Record<string, string>;
			expect(labels).toMatchObject({
				"dev.neo.managed": "1",
				"dev.neo.nas": "nas",
				"dev.neo.nas-addr": server,
			});
			const write = run(
				[
					"docker",
					"run",
					"--rm",
					"-v",
					`${VOLUME}:/v`,
					BUSYBOX,
					"sh",
					"-c",
					"echo shared > /v/file",
				],
				undefined,
				120_000,
			);
			expect(write.status, write.err).toBe(0);
			const read = run(
				[
					"docker",
					"run",
					"--rm",
					"-v",
					`${VOLUME}:/v`,
					BUSYBOX,
					"cat",
					"/v/file",
				],
				undefined,
				120_000,
			);
			expect(read.out.trim()).toBe("shared");
			expect(onServer(["cat", `${NFS_EXPORT}/vol1/file`]).stdout.trim()).toBe(
				"shared",
			);
		});

		it("a volume on a share that Docker may not use, or with a folder that leaves the export, is refused", () => {
			for (const body of [
				{
					name: "neo-t-v2",
					driver: "nfs",
					nfs: { mount: "isoonly", subdir: "x" },
				},
				{
					name: "neo-t-v3",
					driver: "nfs",
					nfs: { mount: "nas", subdir: "a/../../b" },
				},
				{
					name: "neo-t-v4",
					driver: "nfs",
					nfs: { mount: "nope", subdir: "x" },
				},
			])
				expect(
					host.api.mutate("docker.volumes.create", body).error,
				).toBeDefined();
			expect(
				run([
					"docker",
					"volume",
					"ls",
					"-q",
					"--filter",
					"name=neo-t-v",
				]).out.trim(),
			).toBe("");
		});
	},
);
