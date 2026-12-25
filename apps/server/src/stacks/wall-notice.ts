import { mkdirSync } from "node:fs";
import {
	type DockerDriver,
	runsUnlimited,
	type WallPaths,
	type WallState,
} from "@neo/host";
import type { AttentionItem } from "@neo/shared";
import { stackHref } from "./attention.js";
import type { StackRoots } from "./layout.js";
import { checkStack, type WallStack } from "./wall-check.js";
import { writeWallReport } from "./wall-report.js";
import { wallReason } from "./wall-text.js";

// The Home items of the limit on what Compose may open: one when this server does not set it, and one per stack it would
// stop. Both are found out in the background after a start of neod, and asked again while they stand.

/** How old an item may get before a look at Home asks again. */
const STALE_MS = 60_000;

const DOCS = 'See "What Compose can open" in docs/stack-files.md.';

export interface WallNoticeOptions {
	docker: Pick<DockerDriver, "wall" | "compose">;
	roots: StackRoots;
	/** The stacks of this server (not those on another box). */
	stacks: () => WallStack[];
	/** A private folder of neod's. */
	work: string;
	/** Where the answer is left for `neo docker wall-check`. */
	reportFile?: string;
	wallPaths?: WallPaths;
	clock?: () => number;
	onError?: (error: unknown) => void;
}

export class WallNotice {
	private state: WallState | null = null;
	private readonly problems = new Map<string, string>();
	/** Stacks a look could not reach, and those already given their second try. */
	private readonly later = new Set<string>();
	private readonly tried = new Set<string>();
	private looked = 0;
	private running: Promise<void> | null = null;
	private stopped = false;

	constructor(private readonly o: WallNoticeOptions) {}

	private now(): number {
		return (this.o.clock ?? Date.now)();
	}

	/** Looks at everything, in the background. */
	start(): void {
		this.stopped = false;
		this.run(() => this.look(this.o.stacks()));
	}

	/** No further stack is looked at. */
	stop(): void {
		this.stopped = true;
	}

	/** Ends when the look that is under way has ended. */
	async settled(): Promise<void> {
		await this.running;
	}

	private run(work: () => Promise<void>): void {
		if (this.running || this.stopped) return;
		this.running = work()
			.catch((error) => this.o.onError?.(error))
			.finally(() => {
				this.looked = this.now();
				this.running = null;
			});
	}

	private async ask(): Promise<WallState | null> {
		const state = (await this.o.docker.wall?.()) ?? null;
		this.state = state;
		if (state && this.o.reportFile)
			try {
				writeWallReport(this.o.reportFile, state, this.now());
			} catch (error) {
				this.o.onError?.(error);
			}
		return state;
	}

	private async look(stacks: WallStack[]): Promise<void> {
		const state = await this.ask();
		if (!state?.on) {
			this.problems.clear();
			return;
		}
		mkdirSync(this.o.work, { recursive: true, mode: 0o700 });
		const deps = {
			roots: this.o.roots,
			compose: this.o.docker.compose,
			work: this.o.work,
			...(this.o.wallPaths ? { wallPaths: this.o.wallPaths } : {}),
			silent: new Set<string>(),
		};
		for (const stack of stacks) {
			if (this.stopped) return;
			const { problem, unchecked } = await checkStack(deps, stack);
			// left out (a share that did not answer yet): once more, at a later look
			if (unchecked && !this.tried.has(stack.name)) this.later.add(stack.name);
			if (problem === null) this.problems.delete(stack.name);
			else this.problems.set(stack.name, problem);
		}
	}

	/** Asks again while there is something to say: an item goes once its cause is gone. */
	private refresh(): void {
		if (this.now() - this.looked < STALE_MS) return;
		const on = this.state?.on === true;
		if (on && this.problems.size === 0 && this.later.size === 0) return;
		this.run(() => {
			const again = new Set(this.later);
			for (const name of again) this.tried.add(name);
			this.later.clear();
			return this.look(
				// after "not possible" nothing was looked at yet
				this.o
					.stacks()
					.filter((s) => !on || this.problems.has(s.name) || again.has(s.name)),
			);
		});
	}

	attention(): AttentionItem[] {
		this.refresh();
		if (this.state && !this.state.on)
			return [
				{
					id: "compose-wall",
					level: "warn",
					title: "Compose runs without its second protection",
					detail: `${capital(wallReason(this.state.why))}. ${
						runsUnlimited(this.state.why)
							? "Stacks deploy as before."
							: "neod does not start Compose until this is fixed."
					} ${DOCS}`,
					href: "/docker",
				},
			];
		const there = new Set(this.o.stacks().map((s) => s.name));
		return [...this.problems]
			.filter(([name]) => there.has(name))
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, problem]) => ({
				id: `compose-wall:${name}`,
				level: "warn",
				title: `Compose cannot open a file that ${name} needs`,
				detail: problem.slice(0, 1000),
				href: stackHref(name),
			}));
	}
}

const capital = (text: string): string =>
	`${text.charAt(0).toUpperCase()}${text.slice(1)}`;
