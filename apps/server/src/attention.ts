import type { AttentionItem, HostCapacity, Machine } from "@neo/shared";
import type { MachineService } from "./machines/service.js";
import { computeStackAttention } from "./stacks/attention.js";
import type { StackService } from "./stacks/service.js";
import type { StorageService } from "./storage/service.js";

const GB = 2 ** 30;
const gb = (bytes: number): string => (bytes / GB).toFixed(1);

/** A client route for a machine, with every character outside the safe set percent-encoded. */
const machineHref = (name: string): string =>
	`/machines/${[...name]
		.map((c) =>
			/[A-Za-z0-9_.~-]/.test(c)
				? c
				: [...new TextEncoder().encode(c)]
						.map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
						.join(""),
		)
		.join("")}`;

/**
 * What needs the owner, from the machines and the pool: the pool below its reserve (error), thin disks that could
 * outgrow the pool (warn), a machine the host paused because the disk is full (error), a crashed machine (error).
 * Errors come first; within a level the order is stable (pool, then machines by name).
 */
export function computeAttention(
	machines: Machine[],
	capacity: HostCapacity | null,
): AttentionItem[] {
	const items: AttentionItem[] = [];
	if (capacity?.belowReserve)
		items.push({
			id: "pool-below-reserve",
			level: "error",
			title: "Pool below reserve",
			detail: `${gb(capacity.pool.availableBytes)} GB free in the machine storage; ${gb(capacity.reserveBytes)} GB are kept free (Disk > VM reserve ${capacity.reservePercent} %). Delete something or move machines before anything else is created.`,
			href: "/machines",
		});
	if (capacity?.overcommitted)
		items.push({
			id: "pool-overcommitted",
			level: "warn",
			title: "Thin disks overcommit the pool",
			detail: `The disks can grow to ${gb(capacity.provisionedBytes)} GB, the pool holds ${gb(capacity.pool.capacityBytes)} GB. A machine is paused when the host runs out of space.`,
			href: "/machines",
		});
	for (const m of [...machines].sort((a, b) => a.name.localeCompare(b.name))) {
		if (m.state === "paused" && m.pausedReason === "ioerror")
			items.push({
				id: `paused-ioerror:${m.name}`,
				level: "error",
				title: `${m.name} is paused: the host ran out of disk space`,
				detail:
					"Free some space, then resume the machine from its page. Nothing was lost; the guest is frozen where it stopped.",
				href: machineHref(m.name),
			});
		else if (m.state === "crashed")
			items.push({
				id: `crashed:${m.name}`,
				level: "error",
				title: `${m.name} crashed`,
				detail: "The guest stopped unexpectedly. Start it again from its page.",
				href: machineHref(m.name),
			});
	}
	return [
		...items.filter((i) => i.level === "error"),
		...items.filter((i) => i.level === "warn"),
	];
}

/** Who a list is for: the owner's own panel, or a program (the Assistant, MCP, an API token). */
export interface AttentionReader {
	panel: boolean;
}

/** A source with words that someone else chose tells them to the panel only. */
export type AttentionSource = (reader: AttentionReader) => AttentionItem[];

/** Reads the cache of the machine service plus the pool, and tells when the answer changes. */
export class AttentionService {
	constructor(
		private readonly machines: MachineService | undefined,
		private readonly stacks?: StackService,
		/** Other services' items (git polling 3.4, the NAS watch 3.18, Cloudflare 3.11, Docker backups 4.4): read on every list. */
		private readonly sources: AttentionSource[] = [],
		/** Shares that do not answer (4.2b); read from the last status, no helper call. */
		private readonly storage?: Pick<StorageService, "attention">,
		/** Failed and overdue VM backups (4.3b). */
		private readonly backups?: { attention(): AttentionItem[] },
	) {}

	async list(
		reader: AttentionReader = { panel: false },
	): Promise<AttentionItem[]> {
		let own: AttentionItem[] = [];
		if (this.machines) {
			let capacity: HostCapacity | null = null;
			try {
				capacity = await this.machines.capacity();
			} catch {
				// libvirt not reachable: the machines' own states still count, the pool is unknown
			}
			own = computeAttention(this.machines.list(), capacity);
		}
		own = [
			...own,
			...(this.storage?.attention() ?? []),
			...(this.backups?.attention() ?? []),
		];
		let fromStacks: AttentionItem[] = [];
		if (this.stacks) {
			try {
				fromStacks = computeStackAttention(await this.stacks.list());
			} catch {
				// Docker not reachable: the stacks add nothing
			}
		}
		for (const source of this.sources) {
			try {
				fromStacks = [...fromStacks, ...source(reader)];
			} catch {
				// a source that fails adds nothing
			}
		}
		return [
			...own.filter((i) => i.level === "error"),
			...fromStacks.filter((i) => i.level === "error"),
			...own.filter((i) => i.level === "warn"),
			...fromStacks.filter((i) => i.level === "warn"),
		];
	}
}
