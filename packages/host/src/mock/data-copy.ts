import type { RunOnceSpec } from "../ports.js";

// What the mock Docker does for the container that copies apps' data (`apps/server/icloud/data_copy.py`): it keeps what lies in each
// volume and folder as one text, and answers with the program's own lines.

export const MOCK_DATA_LABEL = "dev.neo.data";

export interface MockTree {
	files: number;
	bytes: number;
	/** Stands for everything in it: two places with the same text hold the same. */
	content: string;
}

export class MockDataTrees {
	private readonly trees = new Map<string, MockTree>();
	/** The next run of this kind ends with this code of the program. */
	private readonly failures = new Map<string, string>();

	constructor(
		private readonly volume: (
			name: string,
		) => { bytes: number; device: string | null } | null,
	) {}

	/** `source`: the name of a volume, or the path of a folder. */
	set(source: string, tree: MockTree): void {
		this.trees.set(this.key(source), tree);
	}

	get(source: string): MockTree | null {
		const own = this.trees.get(this.key(source));
		if (own) return own;
		const bytes = this.volume(source)?.bytes ?? 0;
		return bytes > 0 ? { files: 1, bytes, content: `seed:${source}` } : null;
	}

	/** Every place with something in it. */
	places(): string[] {
		return [...this.trees.keys()].sort();
	}

	failNext(mode: string, code: string): void {
		this.failures.set(mode, code);
	}

	/** Docker removed a volume it kept itself; a folder a volume was bound to stays. */
	volumeGone(name: string): void {
		this.trees.delete(`volume:${name}`);
	}

	clear(): void {
		this.trees.clear();
		this.failures.clear();
	}

	run(spec: RunOnceSpec): { code: number } {
		const mode = spec.args[3] ?? "";
		const say = (line: object) => spec.onLine?.(JSON.stringify(line));
		const refuse = (code: string) => {
			say({ event: "error", code });
			return { code: 1 };
		};
		const failure = this.failures.get(mode);
		if (failure !== undefined) {
			this.failures.delete(mode);
			// what a copy that broke off leaves behind
			const to = this.mounted(spec, "/to");
			if (mode === "copy" && to)
				this.set(to, { files: 1, bytes: 1, content: "a part" });
			return refuse(failure);
		}
		const from = this.mounted(spec, "/from");
		const tree = (from && this.get(from)) || {
			files: 0,
			bytes: 0,
			content: "",
		};
		const done = () => {
			const { files, bytes } = tree;
			say({ event: "progress", files, bytes });
			say({ event: "done", files, bytes });
			return { code: 0 };
		};
		if (mode === "remove") {
			const parent = this.mounted(spec, "/parent");
			this.trees.delete(this.key(`${parent}/${spec.args[4]}`));
			return done();
		}
		if (mode === "survey") return done();
		const to = this.mounted(spec, "/to");
		if (!to) return refuse("filesystem");
		if (mode === "copy") {
			if (this.get(to)) return refuse("target_not_empty");
			this.set(to, { ...tree });
			return done();
		}
		return (this.get(to)?.content ?? "") === tree.content
			? done()
			: refuse("different");
	}

	private mounted(spec: RunOnceSpec, target: string): string | null {
		return spec.mounts.find((m) => m.target === target)?.source ?? null;
	}

	private key(source: string): string {
		if (source.startsWith("/")) return source;
		return this.volume(source)?.device ?? `volume:${source}`;
	}
}
