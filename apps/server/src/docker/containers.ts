import type { BoxedDocker, ContainerStats, DockerDriver } from "@neo/host";
import { type BoxId, Container, type ShownRows, shownRows } from "@neo/shared";
import { driverOf } from "./box-of.js";

const SAMPLE_MS = 10_000;
const KEEP_MS = 10 * 60_000;
const IDLE_MS = 60_000;

export interface StatsPoint {
	at: number;
	cpuPercent: number;
	memoryBytes: number;
}

/**
 * Containers with live numbers. `docker stats` is sampled every 10 s while someone looks (a list call or a
 * subscription touches the cache), the samples are kept for 10 minutes for the stack charts, and sampling stops a
 * minute after the last look. Nothing is stored on disk.
 */
export class ContainerService {
	private readonly history = new Map<string, StatsPoint[]>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private lastLook = 0;
	private sampling: Promise<void> | null = null;
	private readonly shown: ShownRows;
	/** The last sample of each box, by container id, and when it was asked (a box never writes into `history`). */
	private readonly away = new Map<
		BoxId,
		{ at: number; asking: boolean; stats: Map<string, ContainerStats> }
	>();

	constructor(
		private readonly o: {
			docker: DockerDriver;
			boxes?: BoxedDocker;
			/** The stack a container of another box belongs to, or null. */
			stackOfFar?: (c: {
				box: BoxId;
				project: string | null;
				labels: Record<string, string>;
			}) => Container["stack"];
			shown?: ShownRows;
			clock: () => number;
			sampleMs?: number;
			onError?: (error: unknown) => void;
		},
	) {
		this.shown = o.shown ?? shownRows(() => {});
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	private look(): void {
		this.lastLook = this.o.clock();
		if (this.timer) return;
		this.timer = setInterval(() => {
			if (this.o.clock() - this.lastLook > IDLE_MS) return this.stop();
			void this.sample();
		}, this.o.sampleMs ?? SAMPLE_MS);
		this.timer.unref?.();
	}

	/** One sample of every running container (shared by callers that arrive while it runs). */
	sample(): Promise<void> {
		if (this.sampling) return this.sampling;
		this.sampling = (async () => {
			try {
				const stats: ContainerStats[] = await this.o.docker.stats();
				const now = this.o.clock();
				const live = new Set(stats.map((s) => s.id));
				for (const id of [...this.history.keys()])
					if (!live.has(id)) this.history.delete(id);
				for (const s of stats) {
					const list = (this.history.get(s.id) ?? []).filter(
						(p) => now - p.at <= KEEP_MS,
					);
					list.push({
						at: s.at,
						cpuPercent: s.cpuPercent,
						memoryBytes: s.memoryBytes,
					});
					this.history.set(s.id, list);
				}
			} catch (error) {
				this.o.onError?.(error);
			}
		})().finally(() => {
			this.sampling = null;
		});
		return this.sampling;
	}

	/** The samples of a container of the last 10 minutes, oldest first. */
	historyOf(id: string): StatsPoint[] {
		return [...(this.history.get(id) ?? [])];
	}

	/** The last numbers of a box; asks for new ones in the background, so that a list never waits for a box. */
	private statsOf(box: BoxId): Map<string, ContainerStats> {
		let entry = this.away.get(box);
		if (!entry) {
			entry = { at: Number.NEGATIVE_INFINITY, asking: false, stats: new Map() };
			this.away.set(box, entry);
		}
		const { boxes, clock } = this.o;
		const current = entry;
		if (
			boxes &&
			!current.asking &&
			clock() - current.at >= (this.o.sampleMs ?? SAMPLE_MS)
		) {
			current.asking = true;
			void (async () => boxes.on(box).stats())()
				.then((stats) => {
					current.stats = new Map(stats.map((s) => [s.id, s]));
					current.at = clock();
				})
				// a box that does not answer has no numbers; its lists say that it is away
				.catch(() => current.stats.clear())
				.finally(() => {
					current.asking = false;
				});
		}
		return current.stats;
	}

	/** The containers of the other boxes. None belongs to a stack (no stack is on another box yet). */
	private async ofBoxes(all: boolean): Promise<Container[]> {
		const containers = (await this.o.boxes?.remote.containers({ all })) ?? [];
		return containers.map(({ labels, seenAt, ...rest }) => {
			const last = rest.offline
				? undefined
				: this.statsOf(rest.box).get(rest.id);
			return {
				...rest,
				stack: this.o.stackOfFar?.({ ...rest, labels }) ?? null,
				...(seenAt === null ? {} : { seenAt }),
				cpuPercent: last?.cpuPercent ?? null,
				memoryBytes: last?.memoryBytes ?? null,
			};
		});
	}

	/** This server's containers; with `boxes`, those of the other boxes after them. */
	async list(all: boolean, o: { boxes?: boolean } = {}): Promise<Container[]> {
		this.look();
		const [containers, away] = await Promise.all([
			// only shown: one container Docker cannot inspect must not cost the others
			this.o.docker.containers({ all, partial: true }),
			o.boxes ? this.ofBoxes(all) : [],
		]);
		if (this.history.size === 0) await this.sample();
		const here = containers.map((c) => {
			const last = this.history.get(c.id)?.at(-1);
			const { labels, ...rest } = c;
			return {
				...rest,
				stack: labels["dev.neo.stack"]
					? (c.project as Container["stack"])
					: null,
				cpuPercent: last?.cpuPercent ?? null,
				memoryBytes: last?.memoryBytes ?? null,
			};
		});
		return this.shown("containers", Container, [...here, ...away]);
	}

	action(
		id: string,
		action: "start" | "stop" | "restart" | "kill" | "remove",
		box?: BoxId,
	): Promise<void> {
		return driverOf(this.o.docker, this.o.boxes, box).containerAction(
			id,
			action,
		);
	}
}
