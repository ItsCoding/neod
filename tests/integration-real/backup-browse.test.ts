import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import { resticContainersLeft, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { ORIGIN, setEnv } from "./vm-api.js";

// B4 on a real host: browsing a backup of a host folder item (restic ls in the pinned container, one folder per call), downloading
// from it through the one-time link (a file as itself, folders and several items as a zip, a name full of pattern characters),
// the comparison of two backups and of the live folder with the newest (restic diff and a dry run of a backup), and the restore of
// single files: as a copy, and in place with the replaced file moved aside. B8 adds a stack with a bind mount: switched on, backed up
// with the stack, browsed below /data/_bind/<key>, one file as a copy and the folder in place (the old content renamed aside inside it).
// Not verified here (NUC only): a folder of a real size.
const remote = `/var/tmp/neo-backup-browse-${process.pid}`;
const MINUTES = 60_000;
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const SHARE = "/mnt/neo/nas";
const FOLDER = "/srv/neo-t-browse";
const SNAP = `/host${FOLDER}`;
const RESTORED = "/var/lib/neo/restored";
const FETCHED = `/var/tmp/neo-browse-fetch-${process.pid}`;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const STACK = "neo-t-bind";
const BIND = "/srv/neo-t-bind-data";
const ODD = "we[ir]d*?.txt";
const FEATURES = [
	"home",
	"docker",
	"docker.backups",
	"settings",
	"settings.storage",
];

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`backup-browse: cases skipped: ${skipNfs}`);

interface ItemView {
	id: string;
	name: string;
}
interface PointView {
	pointId: string;
	at: number;
	/** The keys of the bind mounts a stack's backup holds. */
	binds?: string[];
}
interface Entry {
	name: string;
	path: string;
	type: string;
	size: number;
}
interface Listing {
	path: string;
	entries: Entry[];
	truncated: boolean;
}
interface Changes {
	isNewest: boolean;
	newestPointId: string | null;
	betweenPoints: {
		new: number;
		modified: number;
		removed: number | null;
		entries: { status: string; path: string }[];
	} | null;
	sinceNewest: {
		new: number;
		modified: number;
		removed: number | null;
		entries: { status: string; path: string }[];
	} | null;
}

describe.skipIf(skipRealHost || skipNfs !== null)(
	"browse, download and single-file restore of a host folder item",
	{ timeout: 10 * MINUTES },
	() => {
		let host: NeoHost;
		let id = "";
		const NAME = "Browse folders";

		const points = () =>
			host.api.query<PointView[]>("backups.items.points", { id });
		const browse = (pointId: string, path: string) =>
			host.api.query<Listing>("backups.items.browse", {
				id,
				pointId,
				path,
			});
		const changes = (pointId: string, paths?: string[]) =>
			host.api.query<Changes>("backups.items.changes", {
				id,
				pointId,
				...(paths ? { paths } : {}),
			});
		const link = (pointId: string, paths: string[]) =>
			host.api.do<{ url: string; expiresAt: number }>(
				"backups.items.downloadLink",
				{ id, pointId, paths },
			);
		const restore = (over: Record<string, unknown>) =>
			host.api.mutate("backups.items.restore", {
				itemId: id,
				what: { kind: "whole" },
				...over,
			});
		const restoreJob = (over: Record<string, unknown>) =>
			host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: id,
				what: { kind: "whole" },
				...over,
			});
		const backUp = async () => {
			const started = host.api.do<{ jobId: string }>("backups.items.runNow", {
				id,
			});
			const job = await host.api.job(started.jobId, 5 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
		};
		/** Fetches a link as the signed-in owner into a file of the container; returns the status and the file. */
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

		beforeAll(async () => {
			cleanupInnerDocker();
			sh(`rm -rf ${FOLDER} ${BIND} ${RESTORED} ${FETCHED}`);
			sh(`umount -l ${SHARE} 2>/dev/null; true`);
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
			sh(`mkdir -p ${FOLDER}/sub/deep && echo v1 > ${FOLDER}/a.txt`);
			sh(`echo bee > ${FOLDER}/sub/b.txt`);
			sh(`echo see > ${FOLDER}/sub/deep/c.txt`);
			sh(`echo odd > '${FOLDER}/sub/${ODD}'`);
			id = host.api.do<ItemView>("backups.items.folders.create", {
				name: NAME,
				config: { kind: "host-folders", paths: [FOLDER], excludes: [] },
			}).id;
			await backUp();
		}, 60 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			const left = run([
				"docker",
				"ps",
				"-aq",
				"--filter",
				`label=com.docker.compose.project=${STACK}`,
			])
				.out.split("\n")
				.filter(Boolean);
			if (left.length > 0) run(["docker", "rm", "-f", "-v", ...left]);
			cleanupInnerDocker();
			sh(`rm -rf ${FOLDER} ${BIND} ${RESTORED} ${FETCHED} /srv/stacks/neo-t-*`);
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/neo-backups`]);
		}, 10 * MINUTES);

		it("lists one folder at a time: folders first, the folder itself and what is deeper left out", () => {
			const [point] = points();
			const top = browse(point?.pointId ?? "", SNAP);
			expect(top.path).toBe(SNAP);
			expect(top.entries.map((e) => `${e.type}:${e.name}`)).toEqual([
				"dir:sub",
				"file:a.txt",
			]);
			expect(top.entries.find((e) => e.name === "a.txt")?.size).toBe(3);
			const sub = browse(point?.pointId ?? "", `${SNAP}/sub`);
			expect(sub.entries.map((e) => e.name).sort()).toEqual(
				["b.txt", "deep", ODD].sort(),
			);
			expect(sub.entries.every((e) => e.path.startsWith(`${SNAP}/sub/`))).toBe(
				true,
			);
			// above the folder of the item there is only the way to it
			const root = browse(point?.pointId ?? "", "/host");
			expect(root.entries.map((e) => e.name)).toEqual(["srv"]);
		});

		it("refuses a point that is not one of this item's, a path outside the snapshot and an odd path", () => {
			const [point] = points();
			const bad = (pointId: string, path: string) =>
				host.api.mutate("backups.items.downloadLink", {
					id,
					pointId,
					paths: [path],
				});
			expect(bad("deadbeef", `${SNAP}/a.txt`).error).toBeDefined();
			expect(bad(point?.pointId ?? "", "/etc/shadow").error).toBeDefined();
			expect(bad(point?.pointId ?? "", `${SNAP}/../a.txt`).error).toBeDefined();
			expect(bad(point?.pointId ?? "", "/host/etc/neo").error).toBeDefined();
		});

		it("a file downloads as itself, once, from a one-time link", () => {
			const [point] = points();
			const made = link(point?.pointId ?? "", [`${SNAP}/a.txt`]);
			expect(made.url).toMatch(/^\/api\/backups\/download\/[0-9a-f]{64}$/);
			const got = fetchLink(made.url);
			// the answer's text in the message: a refusal says why (the file is the body of the answer)
			expect(got.status, sh(`head -c 600 ${got.file}`)).toBe(200);
			expect(got.disposition).toMatch(/a\.txt/);
			expect(sh(`cat ${got.file}`)).toBe("v1\n");
			// the link is spent
			expect(fetchLink(made.url, `${FETCHED}/second`).status).not.toBe(200);
		});

		it("a name full of pattern characters is dumped and restored exactly", async () => {
			const [point] = points();
			const got = fetchLink(
				link(point?.pointId ?? "", [`${SNAP}/sub/${ODD}`]).url,
			);
			expect(got.status).toBe(200);
			expect(sh(`cat ${got.file}`)).toBe("odd\n");
			// only that one file comes back as a copy, not what the pattern characters would match
			const started = restoreJob({
				pointId: point?.pointId,
				what: { kind: "paths", paths: [`${SNAP}/sub/${ODD}`] },
				where: "copy",
			});
			const job = await host.api.job(started.jobId, 5 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			const to = String(job.result?.restoredTo);
			expect(to.startsWith(`${RESTORED}/`)).toBe(true);
			expect(sh(`cat '${to}${SNAP}/sub/${ODD}'`)).toBe("odd\n");
			expect(sh(`find ${to} -type f | wc -l`).trim()).toBe("1");
		});

		it("a folder and a selection download as a zip", () => {
			const [point] = points();
			const folder = fetchLink(
				link(point?.pointId ?? "", [`${SNAP}/sub`]).url,
				`${FETCHED}/folder.zip`,
			);
			expect(folder.status).toBe(200);
			expect(folder.disposition).toMatch(/\.zip/);
			expect(sh(`head -c 2 ${folder.file}`)).toBe("PK");
			const several = fetchLink(
				link(point?.pointId ?? "", [`${SNAP}/a.txt`, `${SNAP}/sub/b.txt`]).url,
				`${FETCHED}/several.zip`,
			);
			expect(several.status).toBe(200);
			expect(sh(`head -c 2 ${several.file}`)).toBe("PK");
			// the archive is whole: a reader can list it
			if (run(["bash", "-c", "command -v unzip"]).status === 0) {
				expect(sh(`unzip -l ${several.file}`)).toMatch(/a\.txt/);
				expect(sh(`unzip -l ${several.file}`)).toMatch(/b\.txt/);
				expect(run(["unzip", "-t", folder.file]).status).toBe(0);
			}
		});

		it("what changed: the backup against the newest, and the folder now against the newest", async () => {
			const [first] = points();
			sh(`echo v2 > ${FOLDER}/a.txt && echo new > ${FOLDER}/sub/new.txt`);
			await backUp();
			sh(`echo later > ${FOLDER}/later.txt`);
			const view = changes(first?.pointId ?? "");
			expect(view.isNewest).toBe(false);
			expect(view.betweenPoints).not.toBeNull();
			const between = view.betweenPoints;
			expect(between?.modified).toBeGreaterThanOrEqual(1);
			expect(between?.new).toBeGreaterThanOrEqual(1);
			const listed = (between?.entries ?? []).map(
				(e) => `${e.status}:${e.path}`,
			);
			expect(listed).toContain(`modified:${SNAP}/a.txt`);
			expect(listed).toContain(`new:${SNAP}/sub/new.txt`);
			// a dry run of a backup sees what was added since the newest backup, not what was deleted
			const since = view.sinceNewest;
			expect(since?.removed).toBeNull();
			expect((since?.entries ?? []).map((e) => e.path)).toContain(
				`${SNAP}/later.txt`,
			);
			// only below the picked paths
			const picked = changes(first?.pointId ?? "", [`${SNAP}/a.txt`]);
			expect((picked.betweenPoints?.entries ?? []).map((e) => e.path)).toEqual([
				`${SNAP}/a.txt`,
			]);
			// the newest backup compares with nothing
			const newest = points()[0];
			expect(changes(newest?.pointId ?? "").isNewest).toBe(true);
		});

		it("one file is restored in place: it needs the name, the old file is moved aside, the rest is untouched", async () => {
			const list = points();
			const oldest = list[list.length - 1];
			sh(`echo v3 > ${FOLDER}/a.txt && echo keep > ${FOLDER}/sub/b.txt`);
			const refused = restore({
				pointId: oldest?.pointId,
				what: { kind: "paths", paths: [`${SNAP}/a.txt`] },
				where: "in-place",
				confirm: "browse folders",
			});
			expect(refused.error).toBeDefined();
			expect(sh(`cat ${FOLDER}/a.txt`)).toBe("v3\n");
			// the whole folder of the item is not a single file
			expect(
				restore({
					pointId: oldest?.pointId,
					what: { kind: "paths", paths: [SNAP] },
					where: "in-place",
					confirm: NAME,
				}).error,
			).toBeDefined();
			const started = restoreJob({
				pointId: oldest?.pointId,
				what: { kind: "paths", paths: [`${SNAP}/a.txt`] },
				where: "in-place",
				confirm: NAME,
			});
			const job = await host.api.job(started.jobId, 5 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(sh(`cat ${FOLDER}/a.txt`)).toBe("v1\n");
			expect(sh(`cat ${FOLDER}/sub/b.txt`)).toBe("keep\n");
			const aside = sh(
				`find ${FOLDER} -path '*/.neo-before-restore-*/a.txt'`,
			).trim();
			expect(aside).not.toBe("");
			expect(sh(`cat ${aside}`)).toBe("v3\n");
			expect(String(job.result?.keptAside)).toMatch(
				/^\.neo-before-restore-\d{8}-\d{4}$/,
			);
			// nothing else was moved aside
			expect(
				sh(`find ${FOLDER} -path '*/.neo-before-restore-*' -type f`)
					.trim()
					.split("\n"),
			).toHaveLength(1);
		});

		it("a bind mount of a stack is backed up with it, browsed, downloaded, and restored: one file as a copy, the folder in place", async () => {
			sh(
				`mkdir -p ${BIND}/deep && echo b1 > ${BIND}/photo.txt && echo b2 > ${BIND}/deep/x.txt`,
			);
			const compose = `services:
  web:
    image: ${BUSYBOX}
    command: ["sh", "-c", "sleep 3600"]
    volumes:
      - ${BIND}:/media
`;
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
			// a tick counts for what was shown with it
			const shown = host.api.do<{ riskKeys: string[] }>(
				"stacks.compose.validate",
				{ name: STACK, text: compose },
			).riskKeys;
			const deployed = host.api.do<{ jobId: string }>("stacks.deploy", {
				name: STACK,
				opId: host.api.opId(),
				acknowledge: ["bind_outside_roots"],
				shown,
			});
			const built = await host.api.job(deployed.jobId, 10 * MINUTES);
			expect(built.state, built.message).toBe("succeeded");

			const item = host.api
				.query<{ id: string; name: string; kind: string }[]>(
					"backups.items.list",
				)
				.find((i) => i.kind === "stack" && i.name === STACK);
			expect(item).toBeDefined();
			const stackId = item?.id ?? "";
			const config = host.api.query<{
				kind: "stack";
				bindMounts: { source: string; enabled: boolean }[];
			}>("backups.items.config", { id: stackId });
			// the bind mount is listed, and off until the owner switches it on
			expect(config.bindMounts.map((b) => [b.source, b.enabled])).toEqual([
				[BIND, false],
			]);
			host.api.do("backups.items.setConfig", {
				id: stackId,
				config: {
					...config,
					bindMounts: config.bindMounts.map((b) => ({ ...b, enabled: true })),
				},
			});
			const started = host.api.do<{ jobId: string }>("backups.items.runNow", {
				id: stackId,
			});
			const ran = await host.api.job(started.jobId, 10 * MINUTES);
			expect(ran.state, ran.message).toBe("succeeded");
			const [point] = host.api.query<PointView[]>("backups.items.points", {
				id: stackId,
			});
			const pointId = point?.pointId ?? "";
			const key = point?.binds?.[0] ?? "";
			expect(key).toMatch(/^[a-z0-9][a-z0-9-]*$/);

			const list = (path: string) =>
				host.api.query<Listing>("backups.items.browse", {
					id: stackId,
					pointId,
					path,
				});
			expect(list("/data/_bind").entries.map((e) => e.name)).toEqual([key]);
			const root = list(`/data/_bind/${key}`);
			expect(root.entries.map((e) => `${e.type}:${e.name}`)).toEqual([
				"dir:deep",
				"file:photo.txt",
			]);
			// the grouping folder is not something to take away; a file in it is
			expect(
				host.api.mutate("backups.items.downloadLink", {
					id: stackId,
					pointId,
					paths: ["/data/_bind"],
				}).error,
			).toBeDefined();
			const dl = host.api.do<{ url: string }>("backups.items.downloadLink", {
				id: stackId,
				pointId,
				paths: [`/data/_bind/${key}/photo.txt`],
			});
			const got = fetchLink(dl.url, `${FETCHED}/bind-photo`);
			expect(got.status).toBe(200);
			expect(sh(`cat ${got.file}`)).toBe("b1\n");

			// one file as a copy: in the restore area, the bind's folder is not touched
			sh(`echo changed > ${BIND}/photo.txt && echo extra > ${BIND}/extra.txt`);
			const copy = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: stackId,
				pointId,
				what: { kind: "paths", paths: [`/data/_bind/${key}/photo.txt`] },
				where: "copy",
			});
			const copied = await host.api.job(copy.jobId, 5 * MINUTES);
			expect(copied.state, copied.message).toBe("succeeded");
			const to = String(copied.result?.restoredTo);
			expect(to.startsWith(`${RESTORED}/`)).toBe(true);
			expect(sh(`cat '${to}/data/_bind/${key}/photo.txt'`)).toBe("b1\n");
			expect(sh(`cat ${BIND}/photo.txt`)).toBe("changed\n");

			// the whole bind mount in place needs the stack's name; the old content is renamed aside inside the folder
			expect(
				host.api.mutate("backups.items.restore", {
					itemId: stackId,
					pointId,
					what: { kind: "bind", key },
					where: "in-place",
					confirm: "neo-t",
				}).error,
			).toBeDefined();
			const placed = host.api.do<{ jobId: string }>("backups.items.restore", {
				itemId: stackId,
				pointId,
				what: { kind: "bind", key },
				where: "in-place",
				confirm: STACK,
			});
			const done = await host.api.job(placed.jobId, 10 * MINUTES);
			expect(done.state, done.message).toBe("succeeded");
			expect(sh(`cat ${BIND}/photo.txt`)).toBe("b1\n");
			expect(sh(`cat ${BIND}/deep/x.txt`)).toBe("b2\n");
			expect(run(["test", "-e", `${BIND}/extra.txt`]).status).not.toBe(0);
			const aside = sh(
				`find ${BIND} -path '*/.neo-before-restore-*/photo.txt'`,
			).trim();
			expect(aside).not.toBe("");
			expect(sh(`cat ${aside}`)).toBe("changed\n");
			expect(
				sh(`find ${BIND} -path '*/.neo-before-restore-*/extra.txt'`).trim(),
			).not.toBe("");
		});

		it("no restic container is left behind", async () => {
			expect(await resticContainersLeft()).toEqual([]);
		});
	},
);
