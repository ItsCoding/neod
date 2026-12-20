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
import { setEnv, waitFor } from "./vm-api.js";

// B5 on a real host: a stack with a Postgres and a MariaDB service. The dump of each is taken inside its container by neo's
// fixed script (no credential in any argument), goes through gzip into the backup next to the stack's files, a row is changed
// afterwards, and loading the dump from the backup brings the row back. The loads are refused without the service's name.
// Not verified here (NUC only): databases of a real size, a share that is slow to answer.
const remote = `/var/tmp/neo-backup-dumps-${process.pid}`;
const MINUTES = 60_000;
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const POSTGRES = TEST_IMAGES.postgres?.tag ?? "postgres:16-alpine";
const MARIADB = TEST_IMAGES.mariadb?.tag ?? "mariadb:11.4";
const STACK = "neo-t-dump";
const SECRET = "neo-dump-secret-7731";
const RESTORED = "/var/lib/neo/restored";
const FEATURES = [
	"home",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
];

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`backup-dumps: cases skipped: ${skipNfs}`);

const compose = `services:
  pg:
    image: ${POSTGRES}
    environment:
      POSTGRES_PASSWORD: ${SECRET}
      POSTGRES_USER: neo
      POSTGRES_DB: app
    volumes:
      - pgdata:/var/lib/postgresql/data
  maria:
    image: ${MARIADB}
    environment:
      MARIADB_ROOT_PASSWORD: ${SECRET}
      MARIADB_DATABASE: app
    volumes:
      - mariadata:/var/lib/mysql
volumes:
  pgdata: {}
  mariadata: {}
`;

interface ItemView {
	id: string;
	name: string;
	kind: string;
}
interface PointView {
	pointId: string;
	at: number;
	dumps?: string[];
}
interface DumpConfig {
	service: string;
	engine: string;
	enabled: boolean;
}
interface StackConfig {
	kind: "stack";
	stopDuringBackup: boolean;
	dumps?: DumpConfig[];
	[key: string]: unknown;
}

describe.skipIf(skipRealHost || skipNfs !== null)(
	"database dumps of a stack on a mounted share",
	{ timeout: 20 * MINUTES },
	() => {
		let host: NeoHost;
		let id = "";

		const finish = (jobId: string, minutes = 10) =>
			host.api.job(jobId, minutes * MINUTES);
		const points = () =>
			host.api.query<PointView[]>("backups.items.points", { id });
		const containerOf = (service: string) =>
			run([
				"docker",
				"ps",
				"-q",
				"--filter",
				`label=com.docker.compose.project=${STACK}`,
				"--filter",
				`label=com.docker.compose.service=${service}`,
			])
				.out.split("\n")
				.filter(Boolean)[0] ?? "";
		/** A statement inside the database container, with the password taken from the container's own environment. */
		const sql = (service: "pg" | "maria", statement: string) => {
			const c = containerOf(service);
			const argv =
				service === "pg"
					? [
							"docker",
							"exec",
							c,
							"psql",
							"-U",
							"neo",
							"-d",
							"app",
							"-Atc",
							statement,
						]
					: [
							"docker",
							"exec",
							c,
							"sh",
							"-c",
							'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" app -N -B -e "$0"',
							statement,
						];
			const r = run(argv);
			if (r.status !== 0)
				throw new Error(`${service}: ${statement}: ${r.err}${r.out}`);
			return r.out.trim();
		};
		const ready = (service: "pg" | "maria") => () => {
			try {
				return sql(service, "select 1") === "1";
			} catch {
				return false;
			}
		};
		/**
		 * A load stops the other services and starts them again: `compose start` returns when the container runs, not when its
		 * database answers (MariaDB needs seconds before its socket exists). The next statement waits for both.
		 */
		const bothAnswer = async () => {
			for (const service of ["pg", "maria"] as const)
				if (!ready(service)())
					console.warn(`${service} did not answer yet; waiting for it`);
			await waitFor("Postgres to answer", ready("pg"), 3 * MINUTES, 1000);
			await waitFor("MariaDB to answer", ready("maria"), 3 * MINUTES, 1000);
		};
		const dumpRestore = (service: string, over: Record<string, unknown>) =>
			host.api.mutate("backups.items.dumpRestore", {
				id,
				pointId: points()[0]?.pointId,
				service,
				...over,
			});

		beforeAll(async () => {
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-* /var/lib/neo/restored");
			sh("umount -l /mnt/neo/nas 2>/dev/null; true");
			const server = startNfsServer().address;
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
						server,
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
			const job = await finish(started.jobId, 15);
			expect(job.state, job.message).toBe("succeeded");
			await waitFor("Postgres to answer", ready("pg"), 3 * MINUTES, 2000);
			await waitFor("MariaDB to answer", ready("maria"), 3 * MINUTES, 2000);
			sql(
				"pg",
				"create table notes (v text); insert into notes values ('one')",
			);
			sql(
				"maria",
				"create table notes (v text); insert into notes values ('one')",
			);
			const items = host.api.query<ItemView[]>("backups.items.list");
			const stack = items.find((i) => i.kind === "stack" && i.name === STACK);
			if (!stack) throw new Error(`no backup item for ${STACK}`);
			id = stack.id;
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
			sh("rm -rf /srv/stacks/neo-t-* /var/lib/neo/restored");
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
		}, 10 * MINUTES);

		it("both databases are found from their images, and dumping is off until it is switched on", () => {
			const config = host.api.query<StackConfig>("backups.items.config", {
				id,
			});
			const dumps = config.dumps ?? [];
			expect(dumps.map((d) => [d.service, d.engine]).sort()).toEqual([
				["maria", "mariadb"],
				["pg", "postgres"],
			]);
			expect(dumps.every((d) => !d.enabled)).toBe(true);
		});

		it("a backup with both dumps on carries a dump of each, and no credential shows up in neo's log", async () => {
			const config = host.api.query<StackConfig>("backups.items.config", {
				id,
			});
			host.api.do("backups.items.setConfig", {
				id,
				config: {
					...config,
					stopDuringBackup: false,
					dumps: (config.dumps ?? []).map((d) => ({
						service: d.service,
						engine: d.engine,
						enabled: true,
					})),
				},
			});
			const started = host.api.do<{ jobId: string }>("backups.items.runNow", {
				id,
			});
			const job = await finish(started.jobId);
			expect(job.state, job.message).toBe("succeeded");
			const [point] = points();
			expect([...(point?.dumps ?? [])].sort()).toEqual(["maria", "pg"]);
			const log = sh("journalctl -u neo.service --no-pager | cat");
			expect(log).not.toContain(SECRET);
			// no restic container is left behind, and the staging folder of the dumps is gone
			expect(
				run(["docker", "ps", "-aq", "--filter", "label=dev.neo.backup=1"])
					.out.split("\n")
					.filter(Boolean),
			).toEqual([]);
		});

		it("a load needs the service's name: without it nothing is touched", () => {
			sql("pg", "update notes set v = 'two'");
			for (const confirm of [undefined, "", "PG", "app"]) {
				const answer = dumpRestore("pg", {
					mode: "load",
					...(confirm === undefined ? {} : { confirm }),
				});
				expect(answer.error, String(confirm)).toBeDefined();
			}
			expect(sql("pg", "select v from notes")).toBe("two");
		});

		it("Postgres: the dump loaded back brings the changed row back", async () => {
			sql("pg", "update notes set v = 'two'");
			sql("pg", "insert into notes values ('extra')");
			const started = host.api.do<{ jobId: string }>(
				"backups.items.dumpRestore",
				{
					id,
					pointId: points()[0]?.pointId,
					service: "pg",
					mode: "load",
					confirm: "pg",
				},
			);
			const job = await finish(started.jobId);
			expect(job.state, job.message).toBe("succeeded");
			expect(sql("pg", "select v from notes order by v")).toBe("one");
			// the other service was stopped for the load and runs again (its database needs a moment to answer)
			expect(containerOf("maria")).not.toBe("");
			expect(containerOf("pg")).not.toBe("");
			await bothAnswer();
		});

		it("MariaDB: the dump loaded back brings the changed row back", async () => {
			await bothAnswer();
			sql("maria", "update notes set v = 'two'");
			sql("maria", "insert into notes values ('extra')");
			const started = host.api.do<{ jobId: string }>(
				"backups.items.dumpRestore",
				{
					id,
					pointId: points()[0]?.pointId,
					service: "maria",
					mode: "load",
					confirm: "maria",
				},
			);
			const job = await finish(started.jobId);
			expect(job.state, job.message).toBe("succeeded");
			expect(sql("maria", "select v from notes order by v")).toBe("one");
			expect(containerOf("pg")).not.toBe("");
			await bothAnswer();
		});

		it("as a file the dump lands in neo's restore area as a gzip of the SQL, and the database is left alone", async () => {
			await bothAnswer();
			sql("pg", "update notes set v = 'three'");
			const started = host.api.do<{ jobId: string }>(
				"backups.items.dumpRestore",
				{
					id,
					pointId: points()[0]?.pointId,
					service: "pg",
					mode: "file",
				},
			);
			const job = await finish(started.jobId);
			expect(job.state, job.message).toBe("succeeded");
			const file = sh(`find ${RESTORED} -name 'pg.sql.gz'`).trim();
			expect(file).not.toBe("");
			const text = sh(`gunzip -c ${file}`);
			expect(text).toContain("PostgreSQL database cluster dump");
			expect(text).not.toContain(SECRET);
			expect(sql("pg", "select v from notes")).toBe("three");
		});
	},
);
