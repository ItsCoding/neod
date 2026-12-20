import type { ContainerStats, DockerDriver } from "@neo/host";
import type { Container } from "@neo/shared";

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

	constructor(
		private readonly o: {
			docker: DockerDriver;
			clock: () => number;
			sampleMs?: number;
			onError?: (error: unknown) => void;
		},
	) {}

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

	async list(all: boolean): Promise<Container[]> {
		this.look();
		const containers = await this.o.docker.containers({ all });
		if (this.history.size === 0) await this.sample();
		return containers.map((c) => {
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
	}

	action(
		id: string,
		action: "start" | "stop" | "restart" | "kill" | "remove",
	): Promise<void> {
		return this.o.docker.containerAction(id, action);
	}
}
