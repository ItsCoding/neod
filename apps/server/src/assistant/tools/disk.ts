import {
	type DiskDelta,
	type DiskNode,
	type DiskOwner,
	type DiskScanInfo,
	type Filesystem,
	NeoError,
	NormalisedAbsolutePath,
	type ResultPair,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { redact } from "../../jobs/redact.js";
import {
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { type TableRow, tabled, tableRow } from "../views/list.js";
import { failureOf } from "./docker.js";

// The Assistant's view of the Disk app (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): one read tool that answers "what
// uses the space" from the stored scans. It never scans or changes anything (starting a scan is the owner's, in the Disk app); like every
// tool it goes through the owner's session (`ctx.caller`), so the router's guards stay in force. The answers carry names and sizes only.

const KIB = 1024;
const DEFAULT_LIMIT = 10;
const GROWTH_LINES = 5;
const OWNERS_SHOWN = 3;

const size = (bytes: number): string => {
	if (bytes >= KIB ** 4) return `${(bytes / KIB ** 4).toFixed(1)} TiB`;
	if (bytes >= KIB ** 3) return `${(bytes / KIB ** 3).toFixed(1)} GiB`;
	if (bytes >= KIB ** 2) return `${(bytes / KIB ** 2).toFixed(1)} MiB`;
	if (bytes >= KIB) return `${(bytes / KIB).toFixed(1)} KiB`;
	return `${bytes} B`;
};
const when = (ms: number): string =>
	`${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const joinPath = (parent: string, name: string): string =>
	parent === "/" ? `/${name}` : `${parent}/${name}`;

function ownerText(o: DiskOwner): string {
	switch (o.kind) {
		case "container":
			return `container ${o.container ?? "?"}${o.stack ? ` (stack ${o.stack})` : ""}`;
		case "stack":
			return `stack ${o.stack ?? "?"}${o.service ? `, service ${o.service}` : ""}${o.planned ? " (in its compose file, not deployed yet)" : ""}`;
		case "machine":
			return `machine ${o.machine ?? "?"}`;
		case "machine-pool":
			return `machine storage pool ${o.area ?? "?"}`;
		case "neo":
			return `neod (${o.area ?? "its own data"})`;
	}
}
const ownersText = (owners: DiskOwner[] | undefined): string =>
	owners && owners.length > 0
		? ` — used by ${owners.slice(0, OWNERS_SHOWN).map(ownerText).join("; ")}`
		: "";

/** The file system that holds `path`: the longest mount point that is the path or one of its parents. */
function holding(filesystems: Filesystem[], path: string): Filesystem | null {
	let best: Filesystem | null = null;
	for (const f of filesystems)
		if (
			(f.mount === "/" || path === f.mount || path.startsWith(`${f.mount}/`)) &&
			(!best || f.mount.length > best.mount.length)
		)
			best = f;
	return best;
}

const isNotFound = (error: unknown): boolean =>
	error instanceof TRPCError &&
	error.cause instanceof NeoError &&
	error.cause.code === "NOT_FOUND";

async function respond(body: () => Promise<string>): Promise<ToolResult> {
	try {
		return { text: redact(await body()) };
	} catch (error) {
		if (error instanceof ToolFailure) throw error;
		throw failureOf(error, redact);
	}
}

type DiskCaller = {
	filesystems(): Promise<Filesystem[]>;
	latest(i: { root: string }): Promise<DiskScanInfo | null>;
	history(i: {
		root: string;
	}): Promise<{ id: number; state: "done" | "incomplete" }[]>;
	node(i: {
		scanId: number;
		path: string;
	}): Promise<{ scan: DiskScanInfo; node: DiskNode }>;
	owners(i: { paths: string[] }): Promise<Record<string, DiskOwner[]>>;
	compare(i: {
		root: string;
		fromScanId: number;
		toScanId: number;
		path: string;
	}): Promise<DiskDelta[]>;
};

/** The text of the overview, and the same as names and values for the card. */
async function overview(
	disk: DiskCaller,
): Promise<{ text: string; pairs?: ResultPair[] }> {
	const filesystems = await disk.filesystems();
	if (filesystems.length === 0)
		return { text: "The Disk app knows no file systems." };
	const lines: string[] = [];
	const pairs: ResultPair[] = [];
	for (const f of filesystems) {
		const last = await disk.latest({ root: f.mount });
		const kind = `${f.fsType}${f.kind === "nas" ? ", NAS" : ""}`;
		const used = `${size(f.usedBytes)} of ${size(f.sizeBytes)}`;
		const scanned = last
			? `${when(last.finishedAt ?? last.startedAt)}${last.state === "incomplete" ? " (not finished)" : ""}`
			: undefined;
		lines.push(
			`- ${f.mount} (${kind}): ${used} used (${Math.round(f.usedPercent)} %), ${size(f.freeBytes)} free; ${scanned ? `last scanned ${scanned}` : "not scanned yet"}`,
		);
		pairs.push({
			name: f.mount,
			pairs: [
				{ name: "Used", value: used },
				{ name: "Free", value: size(f.freeBytes) },
				{ name: "Kind", value: kind },
				{ name: "Last scan", value: scanned ?? "not scanned yet" },
			],
		});
	}
	return {
		text: `File systems:\n${lines.join("\n")}\n\nGive a path to see what uses the space under it (the biggest folders, who uses them, what grew).`,
		pairs,
	};
}

async function underPath(
	disk: DiskCaller,
	path: string,
	limit: number,
	hand: (rows: TableRow[]) => string[],
): Promise<string> {
	const filesystems = await disk.filesystems();
	const fs = holding(filesystems, path);
	if (!fs)
		return `${path} is not on a file system the Disk app scans (it knows: ${filesystems.map((f) => f.mount).join(", ") || "none"}).`;
	const root = fs.mount;
	const latest = await disk.latest({ root });
	if (!latest)
		return `${root} has not been scanned yet, so there are no sizes to show. The owner can start a scan in the Disk app (Overview); a nightly scan runs at 04:00 host time.`;
	let found: { scan: DiskScanInfo; node: DiskNode };
	try {
		found = await disk.node({ scanId: latest.id, path });
	} catch (error) {
		if (isNotFound(error))
			return `${path} is not in the scan of ${root} from ${when(latest.finishedAt ?? latest.startedAt)}: it is smaller than the scan keeps, newer than the scan, or it does not exist.`;
		throw error;
	}
	const { node } = found;
	const lines: string[] = [];
	lines.push(
		`${path}: ${size(node.disk)} on disk (scan of ${root} from ${when(latest.finishedAt ?? latest.startedAt)}).`,
	);
	if (latest.state === "incomplete")
		lines.push(
			"This scan did not finish (it was stopped or ran out of time), so the sizes are a lower bound.",
		);
	const all = node.children ?? [];
	const real = all
		.filter((c) => !c.other)
		.sort((a, b) => b.disk - a.disk || (a.name < b.name ? -1 : 1));
	const folded = all.find((c) => c.other);
	const shown = real.slice(0, limit);

	const owners = await disk
		.owners({ paths: [path, ...shown.map((c) => joinPath(path, c.name))] })
		.catch(() => ({}) as Record<string, DiskOwner[]>);
	const own = ownersText(owners[path]);
	if (own) lines.push(`${path}${own}`);

	if (!node.dir) lines.push(`${path} is a file.`);
	else if (shown.length === 0) lines.push("There is nothing big in it.");
	else {
		lines.push("Biggest:");
		for (const c of shown) {
			const p = joinPath(path, c.name);
			const at = `${p}${c.dir ? "/" : ""}`;
			const used = `${size(c.disk)}${ownersText(owners[p])}`;
			lines.push(...hand([tableRow(`- ${at}: ${used}`, at, used)]));
		}
	}
	if (real.length > shown.length)
		lines.push(`…and ${real.length - shown.length} more.`);
	if (folded?.other)
		lines.push(
			`Plus ${folded.other.count} smaller ${folded.other.count === 1 ? "item" : "items"} (${size(folded.disk)} together) that the scan does not list one by one.`,
		);

	const before = (await disk.history({ root })).find(
		(h) => h.state === "done" && h.id !== latest.id,
	);
	if (before && node.dir) {
		const deltas = await disk
			.compare({
				root,
				fromScanId: before.id,
				toScanId: latest.id,
				path,
			})
			.catch(() => [] as DiskDelta[]);
		const grew = deltas
			.filter((d) => d.delta > 0)
			.sort((a, b) => b.delta - a.delta || (a.path < b.path ? -1 : 1))
			.slice(0, GROWTH_LINES);
		if (grew.length > 0) {
			lines.push("Growth since the scan before:");
			for (const d of grew) {
				const growth = `+${size(d.delta)} (${size(d.before)} to ${size(d.after)})${d.status === "added" ? ", new" : ""}`;
				lines.push(
					...hand([tableRow(`- ${d.path}: ${growth}`, d.path, growth)]),
				);
			}
		}
	}
	return lines.join("\n");
}

export const diskTools: ToolModule = (registry: ToolRegistry) => {
	registry.registerTool({
		name: "disk_usage",
		shows: "list",
		description:
			"What uses the disk space of this server (not of a second box), from the Disk app's stored scans (nothing is scanned or changed by this tool). Without `path`: the file systems and NAS shares with their space and when each was last scanned. With an absolute `path`: the biggest folders and files under it (at most `limit`, default 10), who uses them (a container, a stack, a machine, neod itself), and what grew since the scan before. The sizes are as of the last scan, which the answer dates; a path that was never scanned says so. Starting a scan is done by the owner in the Disk app.",
		risk: "read",
		input: z.object({
			path: NormalisedAbsolutePath.optional(),
			limit: z.number().int().min(1).max(30).optional(),
		}),
		execute: (input, ctx) =>
			tabled(async (hand) => {
				let pairs: ResultPair[] | undefined;
				const result = await respond(async () => {
					const disk = ctx.caller.disk as unknown as DiskCaller;
					if (input.path !== undefined)
						return underPath(
							disk,
							input.path,
							input.limit ?? DEFAULT_LIMIT,
							hand,
						);
					const found = await overview(disk);
					pairs = found.pairs;
					return found.text;
				});
				return pairs ? { ...result, facts: { pairs } } : result;
			}),
	});
};
