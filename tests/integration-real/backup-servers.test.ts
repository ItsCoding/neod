import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import { run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { ORIGIN, setEnv, waitFor } from "./vm-api.js";

// B6 on a real host: neo backs up other servers over SSH. Two "other servers" are used, both reached by their address:
//  - the NFS server container (a second dev target with its own sshd, systemd and a user that has neo's key): folders are
//    backed up, restored as a copy and in place, and its host key is changed on purpose (neo must refuse until told otherwise);
//  - this host itself, through a login of its own (`srvbk`, in the docker group, with passwordless sudo): a compose project with a
//    Postgres service, stopped during its backup, its database dumped over ssh, restored in place and loaded from the dump.
// B8 adds Browse, download, "what changed" and the restore of single files for the backups of a server: the copy below /mirror,
// a link shown with the target it had on the server (rsync's --munge-links prefix taken off) and never followed, a file as a copy.
// Not verified here (NUC only): a server with a slow or flaky link, a real Debian server's sudo policy.
const remote = `/var/tmp/neo-backup-servers-${process.pid}`;
const MINUTES = 60_000;
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const POSTGRES = TEST_IMAGES.postgres?.tag ?? "postgres:16-alpine";
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const PROJECT = "neo-t-srv";
const PROJECT_DIR = `/srv/${PROJECT}`;
const BOX = "neo-t-box";
const DATA = "/srv/neo-t-data";
const USER = "srvbk";
const SECRET = "neo-srv-secret-5519";
const FEATURES = [
	"home",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
];

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`backup-servers: cases skipped: ${skipNfs}`);

// the labels Coolify puts on what it deploys: the scan reads them through the real `docker inspect` template, and the item is named after
// the resource (`this-host › neo-t-app`), not the compose project
const COOLIFY = {
	resource: "neo-t-app",
	project: "home",
	environment: "production",
};
const compose = `services:
  pg:
    image: ${POSTGRES}
    labels:
      coolify.managed: "true"
      coolify.type: application
      coolify.resourceName: ${COOLIFY.resource}
      coolify.projectName: ${COOLIFY.project}
      coolify.environmentName: ${COOLIFY.environment}
    environment:
      POSTGRES_PASSWORD: ${SECRET}
      POSTGRES_USER: neo
      POSTGRES_DB: app
    volumes:
      - pgdata:/var/lib/postgresql/data
volumes:
  pgdata: {}
`;

// an app with a compose volume without a name, which Docker names itself; not a database image, so nothing is dumped
const ANON = "neo-t-anon";
const ANON_DIR = `/srv/${ANON}`;
const anonCompose = `services:
  web:
    image: ${BUSYBOX}
    entrypoint: ["sleep", "3600"]
    init: true
    stop_grace_period: 1s
    volumes:
      - /data
`;

interface ItemView {
	id: string;
	name: string;
	kind: string;
	group: string;
}
interface PointView {
	pointId: string;
	at: number;
	dumps?: string[];
	filesStopped?: boolean;
}
interface Test {
	ok: boolean;
	reachable: boolean;
	hostKey: { fingerprint: string; state: string } | null;
	authenticated: boolean | null;
	error: string | null;
	rights: {
		root: boolean;
		sudo: boolean;
		docker: boolean;
		rsync: boolean;
	} | null;
}
interface Entry {
	name: string;
	path: string;
	type: string;
	size: number;
	target?: string;
}
interface Listing {
	path: string;
	entries: Entry[];
	truncated: boolean;
}
interface Added {
	server: { id: string; name: string; items: string[] };
	started: string[];
}

describe.skipIf(skipRealHost || skipNfs !== null)(
	"other servers over ssh",
	{ timeout: 30 * MINUTES },
	() => {
		let host: NeoHost;
		let publicKey = "";
		let address = "";
		let files = { server: "", item: "" };
		let project = { server: "", item: "" };

		const finish = (jobId: string, minutes = 10) =>
			host.api.job(jobId, minutes * MINUTES);
		const points = (id: string) =>
			host.api.query<PointView[]>("backups.items.points", { id });
		const backup = async (id: string) => {
			const started = host.api.do<{ jobId: string }>("backups.items.runNow", {
				id,
			});
			return finish(started.jobId);
		};
		const FETCHED = `/var/tmp/neo-servers-fetch-${process.pid}`;
		/** Fetches a one-time link as the signed-in owner into a file; returns the status and the file. */
		const fetchLink = (url: string, file = `${FETCHED}/body`) => {
			sh(`mkdir -p ${FETCHED}`);
			const r = host.api.curl([
				"-o",
				file,
				"-w",
				"%{http_code} %header{content-disposition}",
				"-H",
				`cookie: ${host.api.cookie}`,
				"-H",
				`origin: ${ORIGIN}`,
				"-H",
				`referer: ${ORIGIN}/`,
				`http://127.0.0.1:8080${url}`,
			]);
			const [status = "", ...rest] = r.out.split(" ");
			return { status: Number(status), disposition: rest.join(" "), file };
		};
		/** A command on the NFS server container, as root. */
		const onOther = (script: string) => {
			const r = onServer(["bash", "-c", script]);
			if (r.status !== 0)
				throw new Error(`on the server: ${script}: ${r.stderr}${r.stdout}`);
			return r.stdout.trim();
		};
		const containerOf = () =>
			run([
				"docker",
				"ps",
				"-q",
				"--filter",
				`label=com.docker.compose.project=${PROJECT}`,
			])
				.out.split("\n")
				.filter(Boolean)[0] ?? "";
		const sql = (statement: string) => {
			const r = run([
				"docker",
				"exec",
				containerOf(),
				"psql",
				"-U",
				"neo",
				"-d",
				"app",
				"-Atc",
				statement,
			]);
			if (r.status !== 0)
				throw new Error(`psql: ${statement}: ${r.err}${r.out}`);
			return r.out.trim();
		};
		const ready = () => {
			try {
				return sql("select 1") === "1";
			} catch {
				return false;
			}
		};
		// the container that was started with `docker run` (no compose project)
		const boxSql = (statement: string) => {
			const r = run([
				"docker",
				"exec",
				BOX,
				"psql",
				"-U",
				"neo",
				"-d",
				"app",
				"-Atc",
				statement,
			]);
			if (r.status !== 0)
				throw new Error(`psql in ${BOX}: ${statement}: ${r.err}${r.out}`);
			return r.out.trim();
		};
		const boxReady = () => {
			try {
				return boxSql("select 1") === "1";
			} catch {
				return false;
			}
		};
		/** The login a server has: neo's key is the only way in, and the user may use sudo without a password. */
		const authorize = (run_: (script: string) => unknown) =>
			run_(
				[
					`id ${USER} >/dev/null 2>&1 || useradd -m -s /bin/bash ${USER}`,
					`install -d -m 0700 -o ${USER} -g ${USER} /home/${USER}/.ssh`,
					`printf '%s\\n' '${publicKey}' > /home/${USER}/.ssh/authorized_keys`,
					`chown ${USER}:${USER} /home/${USER}/.ssh/authorized_keys && chmod 0600 /home/${USER}/.ssh/authorized_keys`,
					`printf '%s\\n' '${USER} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/${USER} && chmod 0440 /etc/sudoers.d/${USER}`,
				].join(" && "),
			);
		const fingerprintOf = (target: string, port = 22) => {
			const t = host.api.do<Test>("backups.servers.test", {
				address: target,
				port,
				user: USER,
			});
			if (!t.hostKey) throw new Error(`no host key from ${target}: ${t.error}`);
			return t.hostKey.fingerprint;
		};

		beforeAll(async () => {
			cleanupInnerDocker();
			sh(
				`rm -rf /srv/stacks/neo-t-* ${PROJECT_DIR} ${ANON_DIR} /var/lib/neo/restored /var/lib/neo/backups/mirror`,
			);
			sh("umount -l /mnt/neo/nas 2>/dev/null; true");
			const share = startNfsServer().address;
			address = share;
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			seedImages();
			const pinned = sh(
				"grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2",
			).trim();
			const image =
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
						server: share,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["backups"],
				},
				180,
			);
			host.api.do("backups.docker.update", {
				target: { mount: "nas", folder: "neo-backups/docker" },
			});
			host.api.do("backups.docker.initRepository", {}, 180);

			// the other server: rsync, a login with neo's key, a folder with something in it
			const key = host.api.query<{ available: boolean; publicKey: string }>(
				"backups.servers.publicKey",
			);
			if (!key.available) throw new Error("the key vault is off on the target");
			publicKey = key.publicKey;
			if (onServer(["which", "rsync"]).status !== 0) {
				onServer(["apt-get", "update", "-qq"], 300_000);
				onServer(
					[
						"apt-get",
						"install",
						"-y",
						"-qq",
						"--no-install-recommends",
						"rsync",
						"sudo",
					],
					300_000,
				);
			}
			authorize(onOther);
			onOther(
				`mkdir -p ${DATA}/sub && printf 'one\\n' > ${DATA}/note.txt && printf 'deep\\n' > ${DATA}/sub/deep.txt && chown -R ${USER}:${USER} ${DATA}`,
			);

			// this host as a second server: the same login, docker for it, a compose project with Postgres
			authorize((script) => sh(script as string));
			sh(`usermod -aG docker ${USER}`);
			sh(
				`mkdir -p ${PROJECT_DIR} && printf '%s' '${compose}' > ${PROJECT_DIR}/compose.yaml && chown -R ${USER}:${USER} ${PROJECT_DIR}`,
			);
			sh(`cd ${PROJECT_DIR} && docker compose -p ${PROJECT} up -d`);
			await waitFor("Postgres to answer", ready, 3 * MINUTES, 2000);
			sql("create table notes (v text); insert into notes values ('one')");
		}, 60 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			run(["docker", "compose", "-p", PROJECT, "down", "-v"]);
			run(["docker", "compose", "-p", ANON, "down", "-v"]);
			sh(
				`docker rm -f ${BOX} ${BOX}-renamed >/dev/null 2>&1; docker volume rm ${BOX}_data >/dev/null 2>&1; true`,
			);
			// systemd keeps the user's manager for ten seconds after the last login, and userdel refuses a user that has a process
			const removed = run([
				"bash",
				"-c",
				`id ${USER} >/dev/null 2>&1 || exit 0; systemctl stop "user@$(id -u ${USER}).service"; pkill -KILL -u ${USER}; for i in $(seq 1 50); do pgrep -u ${USER} >/dev/null || break; sleep 0.1; done; userdel -r ${USER} 2>&1; ! id ${USER} >/dev/null 2>&1`,
			]);
			sh(
				`rm -f /etc/sudoers.d/${USER}; rm -rf ${PROJECT_DIR} ${PROJECT_DIR}.neo-* ${ANON_DIR} ${FETCHED} /var/lib/neo/restored /var/lib/neo/backups/mirror; true`,
			);
			cleanupInnerDocker();
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups ${DATA}*`]);
			// a user that stays has the number another file of the same shard asks for
			if (removed.status !== 0)
				throw new Error(`${USER} is still there: ${removed.out}`);
		}, 10 * MINUTES);

		it("the installer put rsync here, and the private key is never in an answer", () => {
			expect(sh("command -v rsync").trim()).not.toBe("");
			const key = JSON.stringify(host.api.query("backups.servers.publicKey"));
			expect(key).toContain("ssh-ed25519");
			expect(key).not.toContain("PRIVATE KEY");
			const list = JSON.stringify(host.api.query("backups.servers.list"));
			expect(list).not.toContain("PRIVATE KEY");
		});

		it("the first look shows the host key without logging in; with the key trusted the login works and the rights are read", () => {
			const first = host.api.do<Test>("backups.servers.test", {
				address,
				port: 22,
				user: USER,
			});
			expect(first.reachable).toBe(true);
			expect(first.authenticated).toBeNull();
			expect(first.hostKey?.state).toBe("new");
			const trusted = host.api.do<Test>("backups.servers.test", {
				address,
				port: 22,
				user: USER,
				trustedFingerprint: first.hostKey?.fingerprint,
			});
			expect(trusted.ok, trusted.error ?? "").toBe(true);
			expect(trusted.rights).toMatchObject({ rsync: true, sudo: true });
			// a login that does not exist is refused, with the reason
			const wrong = host.api.do<Test>("backups.servers.test", {
				address,
				port: 22,
				user: "nobody-here",
				trustedFingerprint: first.hostKey?.fingerprint,
			});
			expect(wrong.ok).toBe(false);
			expect(wrong.error).toMatch(/Permission denied/);
		});

		it("folders are added and backed up: the mirror is private and the snapshot holds the files", async () => {
			const fingerprint = fingerprintOf(address);
			const added = host.api.do<Added>(
				"backups.servers.add",
				{
					name: "example-server",
					address,
					port: 22,
					user: USER,
					trustedFingerprint: fingerprint,
					folders: { paths: [DATA], excludes: [] },
					projects: [],
					backupNow: false,
				},
				120,
			);
			files = {
				server: added.server.id,
				item: added.server.items[0] as string,
			};
			const job = await backup(files.item);
			expect(job.state, job.message).toBe("succeeded");
			const [point] = points(files.item);
			expect(point).toBeDefined();
			const mirror = `/var/lib/neo/backups/mirror/${files.item}`;
			expect(sh(`stat -c '%a %U' ${mirror}`).trim()).toBe("700 neo");
			expect(sh(`cat ${mirror}${DATA}/sub/deep.txt`)).toContain("deep");
			// neither neo's log nor the unit's environment holds the private key
			const log = sh("journalctl -u neo.service --no-pager | cat");
			expect(log).not.toContain("PRIVATE KEY");
		});

		it("Browse: the server's copy is listed below /mirror, a file is downloaded, a link is shown and never followed, one file is restored as a copy", async () => {
			// a link on the server that points out of the folder: the mirror keeps it inert (rsync --munge-links)
			onOther(
				`ln -s /etc/passwd ${DATA}/etc-link && chown -h ${USER}:${USER} ${DATA}/etc-link`,
			);
			const made = await backup(files.item);
			expect(made.state, made.message).toBe("succeeded");
			const pointId = points(files.item)[0]?.pointId ?? "";
			const browse = (path: string) =>
				host.api.query<Listing>("backups.items.browse", {
					id: files.item,
					pointId,
					path,
				});
			expect(browse("/").entries.map((e) => e.path)).toEqual([
				"/dumps",
				"/mirror",
			]);
			// the manifest of the backup is not something to look at
			expect(browse("/dumps").entries).toEqual([]);
			const dir = browse(`/mirror${DATA}`);
			// neo writes the mirror as its own user with --fake-super, so rsync keeps a link as a small regular file that holds the
			// (munged, inert) target text; a real link node would show as a link with its target. Either way nothing is a link to follow.
			expect(dir.entries.map((e) => e.name).sort()).toEqual([
				"etc-link",
				"note.txt",
				"sub",
			]);
			const linkEntry = dir.entries.find((e) => e.name === "etc-link");
			if (linkEntry?.type === "symlink")
				expect(linkEntry.target).toBe("/etc/passwd");
			else expect(linkEntry?.type).toBe("file");
			// a path outside what the backup holds is refused
			expect(
				host.api.mutate("backups.items.browse", {
					id: files.item,
					pointId,
					path: "/mirror/etc",
				}).error,
			).toBeDefined();
			const take = (paths: string[]) =>
				host.api.mutate("backups.items.downloadLink", {
					id: files.item,
					pointId,
					paths,
				});
			// the manifest is not downloaded
			expect(take(["/dumps/.neo-server.json"]).error).toBeDefined();
			// the link comes as what the mirror holds: a plain file with its text, never a link on this host or a read of its target
			if (linkEntry?.type === "symlink")
				expect(take([`/mirror${DATA}/etc-link`]).error).toBeDefined();
			else {
				const lk = host.api.do<{ url: string }>("backups.items.downloadLink", {
					id: files.item,
					pointId,
					paths: [`/mirror${DATA}/etc-link`],
				});
				const taken = fetchLink(lk.url, `${FETCHED}/link`);
				expect(taken.status).toBe(200);
				expect(run(["test", "-L", taken.file]).status).not.toBe(0);
				expect(sh(`cat ${taken.file}`)).toContain("/etc/passwd");
				expect(sh(`cat ${taken.file}`)).not.toContain("root:");
			}
			// a file comes as itself
			const file = host.api.do<{ url: string }>("backups.items.downloadLink", {
				id: files.item,
				pointId,
				paths: [`/mirror${DATA}/note.txt`],
			});
			const got = fetchLink(file.url);
			expect(got.status).toBe(200);
			expect(sh(`cat ${got.file}`)).toBe("one\n");
			// a folder is a zip; its entries are files and folders, never links
			const folder = host.api.do<{ url: string }>(
				"backups.items.downloadLink",
				{ id: files.item, pointId, paths: [`/mirror${DATA}`] },
			);
			const zip = fetchLink(folder.url, `${FETCHED}/folder.zip`);
			expect(zip.status).toBe(200);
			expect(sh(`head -c 2 ${zip.file}`)).toBe("PK");
			if (run(["bash", "-c", "command -v unzip"]).status === 0) {
				const listed = sh(`unzip -Z1 ${zip.file}`);
				expect(listed).toMatch(/note\.txt/);
				expect(listed).toMatch(/deep\.txt/);
				// no entry of the zip is a link (a link shows as `l` in the first column of `unzip -Z`)
				expect(
					sh(`unzip -Z ${zip.file}`)
						.split("\n")
						.filter((l) => l.startsWith("l")),
				).toEqual([]);
			}
			// what changed between this backup and the newest, with no warning that it could not be made
			const view = host.api.query<{
				notes: string[];
				betweenPoints: unknown;
			}>("backups.items.changes", { id: files.item, pointId });
			expect(view.notes.join(" ")).not.toMatch(/could not be compared/);
			// one file goes back as a copy next to the original; the original is not touched
			onOther(`printf 'changed\\n' > ${DATA}/note.txt`);
			const copy = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: files.item,
				pointId,
				what: { kind: "paths", paths: [`/mirror${DATA}/note.txt`] },
				where: "copy",
			});
			const copied = await finish(copy.jobId);
			expect(copied.state, copied.message).toBe("succeeded");
			expect(onOther(`cat ${DATA}/note.txt.neo-restored-*`)).toBe("one");
			expect(onOther(`cat ${DATA}/note.txt`)).toBe("changed");
			// the setup the next cases start from
			onOther(
				`printf 'one\\n' > ${DATA}/note.txt && rm -f ${DATA}/etc-link ${DATA}/note.txt.neo-restored-*`,
			);
			const clean = await backup(files.item);
			expect(clean.state, clean.message).toBe("succeeded");
		});

		it("a copy lands next to the original on the server; in place moves the old content aside first and needs the item's name", async () => {
			onOther(`printf 'changed\\n' > ${DATA}/note.txt`);
			const point = points(files.item)[0]?.pointId;
			const copy = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: files.item,
				pointId: point,
				what: { kind: "whole" },
				where: "copy",
			});
			const copied = await finish(copy.jobId);
			expect(copied.state, copied.message).toBe("succeeded");
			expect(onOther(`cat ${DATA}.neo-restored-*/note.txt`)).toBe("one");
			expect(onOther(`cat ${DATA}/note.txt`)).toBe("changed");

			const without = host.api.mutate("backups.items.restore", {
				itemId: files.item,
				pointId: point,
				what: { kind: "whole" },
				where: "in-place",
			});
			expect(without.error).toBeDefined();
			expect(onOther(`cat ${DATA}/note.txt`)).toBe("changed");

			const placed = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: files.item,
				pointId: point,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "example-server › Folders",
			});
			const done = await finish(placed.jobId);
			expect(done.state, done.message).toBe("succeeded");
			expect(onOther(`cat ${DATA}/note.txt`)).toBe("one");
			expect(onOther(`cat ${DATA}.neo-before-restore-*/note.txt`)).toBe(
				"changed",
			);
		});

		it("a host key that changed is refused until the owner replaces it; the backup fails with the reason", async () => {
			onOther(
				"rm -f /etc/ssh/ssh_host_* && ssh-keygen -A && systemctl restart ssh",
			);
			const t = host.api.do<Test>("backups.servers.test", {
				id: files.server,
			});
			expect(t.ok).toBe(false);
			expect(t.hostKey?.state).toBe("changed");
			expect(t.error).toMatch(/host key changed/);
			const job = await backup(files.item);
			expect(job.state).toBe("failed");
			expect(job.message).toMatch(/host key/);
			// the owner trusts the new key on purpose
			host.api.do("backups.servers.trustHostKey", {
				id: files.server,
				fingerprint: t.hostKey?.fingerprint,
			});
			const again = await backup(files.item);
			expect(again.state, again.message).toBe("succeeded");
		});

		it("a compose project is stopped during its backup, its database dumped over ssh, and both come back", async () => {
			const fingerprint = fingerprintOf("127.0.0.1");
			const found = host.api.query<
				{
					project: string;
					databases: { service: string; engine: string }[];
					coolify: typeof COOLIFY | null;
					coolifyItself: boolean;
				}[]
			>("backups.servers.projects", {
				ref: {
					address: "127.0.0.1",
					port: 22,
					user: USER,
					trustedFingerprint: fingerprint,
				},
			});
			const mine = found.find((p) => p.project === PROJECT);
			expect(mine?.databases).toEqual([{ service: "pg", engine: "postgres" }]);
			// Coolify's names came through the real template, and only they (no other label is asked for)
			expect(mine?.coolify).toEqual(COOLIFY);
			expect(mine?.coolifyItself).toBe(false);
			const added = host.api.do<Added>(
				"backups.servers.add",
				{
					name: "this-host",
					address: "127.0.0.1",
					port: 22,
					user: USER,
					trustedFingerprint: fingerprint,
					projects: [
						{
							project: PROJECT,
							volumes: [{ name: `${PROJECT}_pgdata`, enabled: true }],
							bindMounts: [],
							projectDir: { path: PROJECT_DIR, enabled: true },
							stopDuringBackup: true,
							commands: {},
							dumps: [{ service: "pg", engine: "postgres", enabled: true }],
						},
					],
					backupNow: false,
				},
				120,
			);
			project = {
				server: added.server.id,
				item: added.server.items[0] as string,
			};
			// named after Coolify's resource, not the compose project
			expect(
				host.api
					.query<ItemView[]>("backups.items.list")
					.find((i) => i.id === project.item)?.name,
			).toBe(`this-host › ${COOLIFY.resource}`);
			// the scan knows it is backed up: it is not new, whatever else the host runs
			const scanned = host.api.do<{
				scan: { error: string | null; new: { name: string }[] } | null;
			}>("backups.servers.scan", { id: project.server });
			expect(scanned.scan?.error).toBeNull();
			expect(scanned.scan?.new.map((n) => n.name)).not.toContain(PROJECT);
			const job = await backup(project.item);
			expect(job.state, job.message).toBe("succeeded");
			const [point] = points(project.item);
			expect(point?.dumps).toEqual(["pg"]);
			expect(point?.filesStopped).toBe(true);
			// the project runs again afterwards
			await waitFor("Postgres to run again", ready, 3 * MINUTES, 2000);
			expect(sql("select v from notes")).toBe("one");
			expect(sh("journalctl -u neo.service --no-pager | cat")).not.toContain(
				SECRET,
			);
		});

		it("the project restored in place is stopped and started again with the old content kept aside; a dump loads over ssh with the service's name", async () => {
			sql("update notes set v = 'two'");
			const point = points(project.item)[0]?.pointId;
			const placed = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: project.item,
				pointId: point,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "this-host › neo-t-app",
			});
			const done = await finish(placed.jobId, 15);
			expect(done.state, done.message).toBe("succeeded");
			await waitFor("Postgres to run again", ready, 3 * MINUTES, 2000);
			expect(sql("select v from notes")).toBe("one");
			expect(sh(`ls -d ${PROJECT_DIR}.neo-before-restore-*`).trim()).not.toBe(
				"",
			);

			sql("update notes set v = 'three'");
			const refused = host.api.mutate("backups.items.dumpRestore", {
				id: project.item,
				pointId: point,
				service: "pg",
				mode: "load",
				confirm: "app",
			});
			expect(refused.error).toBeDefined();
			expect(sql("select v from notes")).toBe("three");
			const loaded = host.api.do<{ jobId: string }>(
				"backups.items.dumpRestore",
				{
					id: project.item,
					pointId: point,
					service: "pg",
					mode: "load",
					confirm: "pg",
				},
			);
			const loadJob = await finish(loaded.jobId);
			expect(loadJob.state, loadJob.message).toBe("succeeded");
			expect(sql("select v from notes")).toBe("one");
		});

		it("a container started with docker run is found by the scan, stopped during its backup, dumped, restored in place and loaded; a renamed one fails clearly", async () => {
			const fingerprint = fingerprintOf("127.0.0.1");
			sh(
				`docker rm -f ${BOX} >/dev/null 2>&1; docker volume rm ${BOX}_data >/dev/null 2>&1; true`,
			);
			sh(
				`docker run -d --name ${BOX} -e POSTGRES_PASSWORD=${SECRET} -e POSTGRES_USER=neo -e POSTGRES_DB=app -v ${BOX}_data:/var/lib/postgresql/data ${POSTGRES}`,
			);
			await waitFor("the container's Postgres", boxReady, 3 * MINUTES, 2000);
			boxSql("create table notes (v text); insert into notes values ('one')");

			// the real `docker inspect` template lists it (it has no compose project), with its volume and database, and no compose container
			const found = host.api.query<
				{
					name: string;
					running: boolean;
					volumes: { name: string; mountpoint: string | null }[];
					databases: { service: string; engine: string }[];
				}[]
			>("backups.servers.containers", {
				ref: {
					address: "127.0.0.1",
					port: 22,
					user: USER,
					trustedFingerprint: fingerprint,
				},
			});
			const mine = found.find((c) => c.name === BOX);
			expect(mine?.running).toBe(true);
			expect(mine?.volumes.map((v) => v.name)).toEqual([`${BOX}_data`]);
			expect(mine?.databases).toEqual([{ service: BOX, engine: "postgres" }]);
			expect(found.some((c) => c.name === containerOf().slice(0, 12))).toBe(
				false,
			);
			expect(JSON.stringify(found)).not.toContain(SECRET);

			// the scan lists it as new, as a container
			const scanned = host.api.do<{
				scan: {
					error: string | null;
					new: { kind: string; name: string }[];
				} | null;
			}>("backups.servers.scan", { id: project.server });
			expect(scanned.scan?.error).toBeNull();
			expect(scanned.scan?.new).toContainEqual(
				expect.objectContaining({ kind: "container", name: BOX }),
			);

			const added = host.api.do<Added>(
				"backups.servers.addItems",
				{
					id: project.server,
					projects: [],
					containers: [
						{
							container: BOX,
							volumes: [{ name: `${BOX}_data`, enabled: true }],
							bindMounts: [],
							stopDuringBackup: true,
							commands: {},
							dumps: [{ service: BOX, engine: "postgres", enabled: true }],
						},
					],
					backupNow: false,
				},
				120,
			);
			const item = added.server.items.find((id) => /-c[0-9a-f]{8}$/.test(id));
			expect(item).toBeDefined();
			const view = host.api
				.query<ItemView[]>("backups.items.list")
				.find((i) => i.id === item);
			expect(view).toMatchObject({
				kind: "server-container",
				name: `this-host › ${BOX}`,
			});
			// it is backed up now: not new any more
			expect(
				host.api
					.do<{ scan: { new: { name: string }[] } | null }>(
						"backups.servers.scan",
						{ id: project.server },
					)
					.scan?.new.map((n) => n.name),
			).not.toContain(BOX);

			const job = await backup(item as string);
			expect(job.state, job.message).toBe("succeeded");
			const [point] = points(item as string);
			expect(point?.dumps).toEqual([BOX]);
			expect(point?.filesStopped).toBe(true);
			// that container runs again, and only that one
			await waitFor("the container to run again", boxReady, 3 * MINUTES, 2000);
			expect(boxSql("select v from notes")).toBe("one");
			expect(sql("select v from notes")).toBe("one");

			// restored in place: stopped, its volume put back with the old content kept aside, started again
			boxSql("update notes set v = 'two'");
			const placed = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: item,
				pointId: point?.pointId,
				what: { kind: "whole" },
				where: "in-place",
				confirm: `this-host › ${BOX}`,
			});
			const done = await finish(placed.jobId, 15);
			expect(done.state, done.message).toBe("succeeded");
			await waitFor("the container to run again", boxReady, 3 * MINUTES, 2000);
			expect(boxSql("select v from notes")).toBe("one");
			expect(
				sh(
					`ls -d /var/lib/docker/volumes/${BOX}_data/_data.neo-before-restore-*`,
				).trim(),
			).not.toBe("");

			// a dump is loaded into that container, named by it
			boxSql("update notes set v = 'three'");
			const loaded = host.api.do<{ jobId: string }>(
				"backups.items.dumpRestore",
				{
					id: item,
					pointId: point?.pointId,
					service: BOX,
					mode: "load",
					confirm: BOX,
				},
			);
			const loadJob = await finish(loaded.jobId);
			expect(loadJob.state, loadJob.message).toBe("succeeded");
			expect(boxSql("select v from notes")).toBe("one");

			// a container that was renamed fails the run with a clear message, and the other one is not touched
			sh(`docker rename ${BOX} ${BOX}-renamed`);
			const lost = await backup(item as string);
			expect(lost.state).toBe("failed");
			expect(lost.message).toMatch(
				new RegExp(`The container ${BOX} was not found on the server`),
			);
			sh(`docker rename ${BOX}-renamed ${BOX}`);
			expect(sql("select v from notes")).toBe("one");
		});

		it("an app with unnamed volumes that is deployed again is followed by the next backup, and an older backup restores into the new volume", async () => {
			sh(
				`mkdir -p ${ANON_DIR} && printf '%s' '${anonCompose}' > ${ANON_DIR}/compose.yaml`,
			);
			// what a redeploy does (Coolify makes new containers): new unnamed volumes, under new names
			const deploy = () =>
				sh(
					`cd ${ANON_DIR} && docker compose -p ${ANON} up -d --force-recreate --renew-anon-volumes`,
				);
			const inApp = (script: string) =>
				sh(
					`cd ${ANON_DIR} && docker compose -p ${ANON} exec -T web sh -c '${script}'`,
				).trim();
			deploy();
			inApp("echo one > /data/f.txt");

			const added = host.api.do<{ made: string[] }>(
				"backups.servers.backUpFound",
				{ id: project.server, names: [{ kind: "project", name: ANON }] },
				120,
			);
			const item = added.made[0] as string;
			const volumes = () =>
				host.api.query<{
					volumes: {
						name: string;
						enabled: boolean;
						mounts?: { service: string | null; path: string }[];
					}[];
				}>("backups.items.config", { id: item }).volumes;
			const dataVolume = () =>
				volumes().find((v) => v.mounts?.[0]?.path === "/data")?.name as string;
			// the real `docker inspect` template says where each volume is mounted
			expect(volumes().map((v) => v.mounts?.[0])).toContainEqual({
				service: "web",
				path: "/data",
			});
			const before = dataVolume();
			expect(before).toMatch(/^[0-9a-f]{64}$/);
			const first = await backup(item);
			expect(first.state, first.message).toBe("succeeded");
			const [old] = points(item);

			deploy();
			inApp("echo two > /data/f.txt");
			const second = await backup(item);
			expect(second.state, second.message).toBe("succeeded");
			expect(dataVolume()).not.toBe(before);
			expect(dataVolume()).toMatch(/^[0-9a-f]{64}$/);
			const [run] = host.api.query<{ error: string | null }[]>(
				"backups.items.runs",
				{ itemId: item, limit: 1 },
			);
			expect(run?.error).toContain("unnamed volume of web, /data");

			const placed = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: item,
				pointId: old?.pointId,
				what: { kind: "volume", name: dataVolume() },
				where: "in-place",
				confirm: `this-host › ${ANON}`,
			});
			const done = await finish(placed.jobId, 15);
			expect(done.state, done.message).toBe("succeeded");
			expect(inApp("cat /data/f.txt")).toBe("one");
		});

		it("removing a server keeps its items and their backups; deleting an item needs its name and forgets its backups", () => {
			const before = points(files.item).length;
			expect(before).toBeGreaterThan(0);
			host.api.do("backups.servers.remove", {
				id: files.server,
				confirm: "example-server",
			});
			expect(
				host.api
					.query<{ servers: { id: string }[] }>("backups.servers.list")
					.servers.some((s) => s.id === files.server),
			).toBe(false);
			// the item stays (switched off, "server removed") with every backup it had
			const kept = host.api
				.query<ItemView[]>("backups.items.list")
				.find((i) => i.id === files.item);
			expect(kept).toBeDefined();
			expect(points(files.item)).toHaveLength(before);
			// nothing can run against a server that is not there
			const run_ = host.api.mutate("backups.items.runNow", { id: files.item });
			expect(run_.error).toBeDefined();
			// deleting it asks for the item's name; a wrong one changes nothing
			const wrong = host.api.mutate("backups.servers.removeItem", {
				id: files.item,
				confirm: "not the name",
			});
			expect(wrong.error).toBeDefined();
			expect(points(files.item)).toHaveLength(before);
			host.api.do("backups.servers.removeItem", {
				id: files.item,
				confirm: kept?.name,
			});
			const after = host.api.query<ItemView[]>("backups.items.list");
			expect(after.some((i) => i.id === files.item)).toBe(false);
			// the other item of the other server (the compose project) is not touched
			expect(after.some((i) => i.id === project.item)).toBe(true);
			// its copy of the server's files is gone with it
			expect(
				sh(
					`test -e /var/lib/neo/backups/mirror/${files.item} && echo yes; true`,
				),
			).not.toContain("yes");
		});
	},
);
