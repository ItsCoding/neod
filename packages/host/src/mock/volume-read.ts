import { Readable } from "node:stream";
import { VOLUME_PROTOCOL, type VolumeReadSpec } from "../docker/volume-read.js";
import type { SpawnStream } from "../ports.js";

/**
 * What a mock volume holds, by path from the volume's top ("/a/b.txt"). A folder is listed by its direct children; a parent
 * that is not named is made up. `link` entries are links: a path through one is refused like the real script does.
 */
export type MockVolumeNode =
	| { type: "file"; content: string | Buffer; mtime?: number; mode?: number }
	| { type: "dir"; mtime?: number }
	| { type: "link"; mtime?: number }
	| { type: "other"; mtime?: number };
export type MockVolumeFiles = Record<string, MockVolumeNode | string>;

const nodeOf = (value: MockVolumeNode | string): MockVolumeNode =>
	typeof value === "string" ? { type: "file", content: value } : value;

/**
 * The output of the real script over a map of files: the same protocol, so the services above the driver are tested against
 * what they will get. Never a container, never a shell.
 */
export function mockVolumeRead(
	spec: VolumeReadSpec,
	files: MockVolumeFiles | undefined,
	killed: { count: number },
): ReturnType<SpawnStream> {
	const nodes = new Map<string, MockVolumeNode>();
	for (const [path, value] of Object.entries(files ?? {})) {
		nodes.set(path, nodeOf(value));
		// parents that are not named are folders
		for (
			let at = path.lastIndexOf("/");
			at > 0;
			at = path.lastIndexOf("/", at - 1)
		) {
			const parent = path.slice(0, at);
			if (!nodes.has(parent)) nodes.set(parent, { type: "dir" });
		}
	}
	nodes.set("/", { type: "dir" });

	const fail = (code: string) => `${VOLUME_PROTOCOL} ERR ${code}\n`;
	const chunks: (string | Buffer)[] = [];
	const parts = spec.path === "/" ? [] : spec.path.slice(1).split("/");
	let walked = "";
	let linked = false;
	let missing = false;
	for (const part of parts) {
		walked += `/${part}`;
		const node = nodes.get(walked);
		if (!node) {
			missing = true;
			break;
		}
		// a link anywhere in the path, the last part included: the script's real path differs from the given one
		if (node.type === "link") linked = true;
	}
	const target = nodes.get(spec.path);
	if (spec.op === "list") {
		if (missing || !target) chunks.push(fail("NOT_FOUND"));
		else if (linked) chunks.push(fail("LINK"));
		else if (target.type !== "dir") chunks.push(fail("NOT_DIR"));
		else {
			chunks.push(`${VOLUME_PROTOCOL} LIST\n`);
			const prefix = spec.path === "/" ? "/" : `${spec.path}/`;
			const children = [...nodes.entries()]
				.filter(
					([path]) =>
						path !== "/" &&
						path.startsWith(prefix) &&
						!path.slice(prefix.length).includes("/"),
				)
				.sort(([a], [b]) => a.localeCompare(b));
			let n = 0;
			for (const [path, node] of children) {
				n += 1;
				if (n > spec.maxEntries) {
					chunks.push("TRUNCATED\n");
					break;
				}
				const bits =
					node.type === "file"
						? 0o100000
						: node.type === "dir"
							? 0o040000
							: node.type === "link"
								? 0o120000
								: 0o010000;
				const mode = (
					bits | (node.type === "file" ? (node.mode ?? 0o644) : 0o755)
				).toString(16);
				const size =
					node.type === "file" ? Buffer.byteLength(node.content) : 4096;
				const mtime = Math.floor((node.mtime ?? 1_700_000_000_000) / 1000);
				const name = path.slice(prefix.length);
				chunks.push(
					`E ${mode} ${size} ${mtime} ${Buffer.from(name, "utf8").toString("hex")}\n`,
				);
			}
			chunks.push("END\n");
		}
	} else if (missing || !target) chunks.push(fail("NOT_FOUND"));
	else if (linked) chunks.push(fail("LINK"));
	else if (target.type !== "file") chunks.push(fail("NOT_FILE"));
	else {
		const body = Buffer.from(target.content);
		// the mock's files have no change time or inode of their own: the modification time stands for both
		const mtime = Math.floor((target.mtime ?? 1_700_000_000_000) / 1000);
		const from = spec.offset ?? 0;
		chunks.push(
			`${VOLUME_PROTOCOL} FILE ${body.length} ${mtime} ${mtime} 1\n`,
			spec.op === "range"
				? body.subarray(from, from + (spec.length ?? 0))
				: body,
		);
	}

	const stdout = Readable.from(chunks, { objectMode: false });
	const stderr = Readable.from([]);
	let exited = false;
	const listeners: ((code: number | null) => void)[] = [];
	const finish = (code: number | null) => {
		if (exited) return;
		exited = true;
		for (const listener of listeners) listener(code);
	};
	stdout.once("end", () => finish(0));
	stdout.once("close", () => finish(null));
	return {
		stdout,
		stderr,
		kill() {
			if (exited) return;
			killed.count += 1;
			stdout.destroy();
			finish(null);
		},
		onExit(cb) {
			if (exited) queueMicrotask(() => cb(null));
			else listeners.push(cb);
		},
	};
}
