// node read-all.mjs --mode statio|files|all --rounds N --shares nas[,other] [--proc /proc]
//
// Each round reads what design 3 says neod would read, and nothing else. `statio`: per process `stat` and `io`. `files`:
// per process `ns/mnt`, its namespace's `mountinfo`, the `fd/*` and `cwd` links, and the `fdinfo` of the links below a
// mount of a share (design 3.3 steps 1 to 3). `all`: both. Every round also reads mountstats. Nothing a link points to is
// opened, listed or stat'ed. Prints one JSON object: the numbers of every round, and of the last round the holders and
// whose `io` could be read.
import { constants } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	parseFdinfo,
	parseMountinfo,
	parseProcIo,
} from "../../../support/process-sources.ts";

const { values } = parseArgs({
	options: {
		mode: { type: "string", default: "all" },
		rounds: { type: "string", default: "1" },
		shares: { type: "string", default: "" },
		proc: { type: "string", default: "/proc" },
	},
});
const root = values.proc;
const names = values.shares.split(",").filter(Boolean);
const statio = values.mode !== "files";
const files = values.mode !== "statio";

/** `fn` over `items`, 16 at a time (the helper reads /proc the same way). */
async function each(items, fn) {
	let next = 0;
	await Promise.all(
		Array.from({ length: 16 }, async () => {
			while (next < items.length) await fn(items[next++]);
		}),
	);
}

const under = (path, point) =>
	point === "/" || path === point || path.startsWith(`${point}/`);
const below = (path, point) =>
	point === "/" ? path : path.slice(point.length);

/** The share's identity (design 3.3 step 1): the NFS mount at /mnt/neo/<name> in the host's namespace. */
async function hostShares() {
	const host = parseMountinfo(
		await readFile(join(root, "1", "mountinfo"), "utf8"),
	);
	return names.map((name) => {
		const point = `/mnt/neo/${name}`;
		const mount = host.find(
			(m) => m.mountPoint === point && /^nfs4?$/.test(m.fstype),
		);
		return mount
			? { name, point, mounted: true, dev: mount.dev, root: mount.root }
			: { name, point, mounted: false, dev: null, root: null };
	});
}

/**
 * Design 3.3 step 3 as written: the mount's root plus the rest of the link. For NFS the kernel prints "/" as the root of
 * EVERY mount (fs/nfs/super.c, nfs_show_path), also of a bind of a sub folder, so for such a bind this is the path below
 * the bound folder, not below the share. The real-host test pins that.
 */
function sharePath(linked, mount) {
	const rest = below(linked, mount.mountPoint);
	return mount.root === "/" ? rest || "/" : `${mount.root}${rest}`;
}

async function round() {
	const errors = { stat: {}, io: {}, ns: {}, fd: {} };
	const attempt = async (kind, read) => {
		try {
			return await read();
		} catch (error) {
			errors[kind][error.code] = (errors[kind][error.code] ?? 0) + 1;
			return null;
		}
	};
	const out = {
		pids: 0,
		statRead: 0,
		ioRead: 0,
		fdLinks: 0,
		fdinfoRead: 0,
		skippedFds: 0,
		holders: [],
		ioReadable: [],
		ioDenied: [],
	};
	const shares = files ? await hostShares() : [];
	const byDev = new Map(shares.filter((s) => s.mounted).map((s) => [s.dev, s]));
	const namespaces = new Map();
	const pids = (await readdir(root))
		.filter((e) => /^[1-9]\d*$/.test(e))
		.map(Number)
		.sort((a, b) => a - b);
	out.pids = pids.length;

	await each(pids, async (pid) => {
		const dir = join(root, String(pid));
		const comm = async () =>
			(await readFile(join(dir, "comm"), "utf8").catch(() => "")).trim();
		if (statio) {
			const stat = await attempt("stat", () =>
				readFile(join(dir, "stat"), "utf8"),
			);
			if (stat !== null) out.statRead++;
			let code = null;
			const text = await readFile(join(dir, "io"), "utf8").catch((error) => {
				code = error.code;
				errors.io[code] = (errors.io[code] ?? 0) + 1;
				return null;
			});
			if (text !== null && parseProcIo(text)) {
				out.ioRead++;
				out.ioReadable.push(pid);
			} else if (code === "EACCES" || code === "EPERM")
				out.ioDenied.push({ pid, code, comm: await comm() });
		}
		if (!files) return;
		const ns = await attempt("ns", () => readlink(join(dir, "ns", "mnt")));
		if (ns === null) return;
		if (!namespaces.has(ns))
			namespaces.set(
				ns,
				attempt("ns", () => readFile(join(dir, "mountinfo"), "utf8")).then(
					(text) => (text === null ? null : parseMountinfo(text)),
				),
			);
		const mounts = await namespaces.get(ns);
		if (mounts === null) {
			namespaces.delete(ns);
			return;
		}
		const onShares = mounts.filter((m) => byDev.has(m.dev));
		// Step 2: a namespace without a mount of a share is not looked into.
		if (onShares.length === 0) return;

		const holder = async (kind, raw, mount, extra) => {
			const deleted = raw.endsWith(" (deleted)");
			const link = deleted ? raw.slice(0, -" (deleted)".length) : raw;
			const share = byDev.get(mount.dev);
			out.holders.push({
				pid,
				comm: await comm(),
				kind,
				link: raw,
				share: share.name,
				sharePath: sharePath(link, mount),
				deleted,
				mountPoint: mount.mountPoint,
				mountRoot: mount.root,
				mntId: mount.id,
				...extra,
			});
		};

		const fds = (await attempt("fd", () => readdir(join(dir, "fd")))) ?? [];
		for (const fd of fds) {
			const raw = await readlink(join(dir, "fd", fd)).catch(() => null);
			if (raw === null) continue;
			out.fdLinks++;
			if (!onShares.some((m) => under(raw, m.mountPoint))) continue;
			const info = await readFile(join(dir, "fdinfo", fd), "utf8").catch(
				() => null,
			);
			if (info === null) continue;
			out.fdinfoRead++;
			const parsed = parseFdinfo(info);
			const mount = onShares.find((m) => m.id === parsed?.mntId);
			// The fd's own mount decides, not the text: a nested mount below a share is not the share.
			if (!mount || !under(raw, mount.mountPoint)) {
				out.skippedFds++;
				continue;
			}
			await holder("fd", raw, mount, {
				fd: Number(fd),
				pos: parsed.pos,
				flags: parsed.flags,
				fdinfo: info,
			});
		}
		const cwd = await readlink(join(dir, "cwd")).catch(() => null);
		if (cwd !== null) {
			const mount = mounts
				.filter((m) => under(cwd, m.mountPoint))
				// the longest mount point is the one the folder is on; of two at the same place the later one covers
				.reduce(
					(best, m) =>
						!best || m.mountPoint.length >= best.mountPoint.length ? m : best,
					null,
				);
			if (mount && byDev.has(mount.dev)) await holder("cwd", cwd, mount, {});
		}
	});

	const mountstats = await readFile(
		join(root, "self", "mountstats"),
		"utf8",
	).catch(() => "");
	return {
		...out,
		shares,
		namespaces: namespaces.size,
		mountstatsBytes: mountstats.length,
		errors,
	};
}

const status = await readFile(join(root, "self", "status"), "utf8").catch(
	() => "",
);
const field = (name) =>
	new RegExp(`^${name}:\\s+(\\S+)$`, "m").exec(status)?.[1] ?? null;

const rounds = [];
let last;
for (let i = 0; i < Number(values.rounds); i++) {
	const cpu = process.cpuUsage();
	const started = performance.now();
	last = await round();
	const used = process.cpuUsage(cpu);
	const { holders, ioReadable, ioDenied, shares, ...numbers } = last;
	rounds.push({
		ms: Math.round((performance.now() - started) * 10) / 10,
		cpuMs: Math.round((used.user + used.system) / 100) / 10,
		holders: holders.length,
		...numbers,
	});
}

process.stdout.write(
	`${JSON.stringify({
		pid: process.pid,
		oDirectory: constants.O_DIRECTORY,
		self: {
			capBnd: field("CapBnd"),
			seccomp: field("Seccomp"),
			noNewPrivs: field("NoNewPrivs"),
		},
		shares: last.shares,
		rounds,
		holders: last.holders.sort(
			(a, b) => a.pid - b.pid || (a.fd ?? -1) - (b.fd ?? -1),
		),
		ioReadable: last.ioReadable,
		ioDenied: last.ioDenied,
	})}\n`,
);
