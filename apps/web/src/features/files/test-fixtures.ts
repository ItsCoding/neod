import type { FileEntry } from "@neo/shared";
import { trpcError } from "@/test/errors";
import { baseName, parentOf } from "./paths";

/** A small in-memory file system behind the files tRPC calls, for the component tests of the file browser. */
export type FakeNode =
	| { type: "dir" }
	| { type: "file"; content: string }
	| { type: "symlink"; target: string };

export const HOME = "/home/user";

/** `files.placeInfo` of a server where nobody uses anything: a rename, delete or move goes on without a question. */
export const nobodyUses = async ({ paths }: { paths: string[] }) => ({
	items: paths.map((path) => ({ path, real: path, kind: "yours" as const })),
	users: [],
	unchecked: false,
});

export function createFakeFs() {
	const nodes = new Map<string, FakeNode>();
	const entryOf = (path: string, node: FakeNode): FileEntry => ({
		name: baseName(path),
		type: node.type,
		size: node.type === "file" ? node.content.length : 4096,
		mtime: 1_700_000_000_000,
		mode: node.type === "dir" ? 0o755 : 0o644,
		link:
			node.type === "symlink"
				? { target: node.target, kind: "file" as const }
				: null,
	});
	const seed = () => {
		nodes.clear();
		for (const dir of [
			"/",
			"/home",
			HOME,
			`${HOME}/docs`,
			`${HOME}/docs/deep`,
			`${HOME}/empty`,
			`${HOME}/target`,
			"/mnt",
			"/mnt/neo",
			"/mnt/neo/nas",
		])
			nodes.set(dir, { type: "dir" });
		const file = (path: string, content: string) =>
			nodes.set(path, { type: "file", content });
		file(`${HOME}/docs/a.txt`, "inside");
		file(`${HOME}/notes.txt`, "line one\n");
		file(`${HOME}/todo.md`, "- [ ] x\n");
		file(`${HOME}/photo.bin`, "\u0000");
		file(`${HOME}/.profile`, "# hi\n");
		file("/mnt/neo/nas/song.mp3", "la");
	};
	const calls = {
		list: async ({ path }: { path: string }) => {
			const node = nodes.get(path);
			if (!node) throw trpcError("Not found", "NOT_FOUND");
			if (node.type !== "dir")
				throw trpcError("That is not a folder", "INVALID");
			return {
				path,
				entries: [...nodes]
					.filter(([p]) => p !== "/" && parentOf(p) === path)
					.map(([p, n]) => entryOf(p, n)),
				truncated: false,
			};
		},
		stat: async ({ path }: { path: string }) => {
			const node = nodes.get(path);
			if (!node) throw trpcError("Not found", "NOT_FOUND");
			return entryOf(path, node);
		},
		create: async ({ path, kind }: { path: string; kind: "file" | "dir" }) => {
			if (nodes.has(path)) throw trpcError("Already exists", "CONFLICT");
			nodes.set(
				path,
				kind === "dir" ? { type: "dir" } : { type: "file", content: "" },
			);
			return { ok: true };
		},
		rename: async ({ from, to }: { from: string; to: string }) => {
			const node = nodes.get(from);
			if (!node) throw trpcError("Not found", "NOT_FOUND");
			if (nodes.has(to)) throw trpcError("Already exists", "CONFLICT");
			for (const key of [...nodes.keys()]) {
				if (key === from || key.startsWith(`${from}/`)) {
					const moved = nodes.get(key) as FakeNode;
					nodes.delete(key);
					nodes.set(`${to}${key.slice(from.length)}`, moved);
				}
			}
			return { ok: true };
		},
		copy: async ({ from, to }: { from: string; to: string }) => {
			if (!nodes.has(from)) throw trpcError("Not found", "NOT_FOUND");
			if (nodes.has(to)) throw trpcError("Already exists", "CONFLICT");
			let entries = 0;
			for (const [key, node] of [...nodes]) {
				if (key === from || key.startsWith(`${from}/`)) {
					nodes.set(`${to}${key.slice(from.length)}`, node);
					entries += 1;
				}
			}
			return {
				entries,
				bytes: 0,
				skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
			};
		},
		remove: async ({
			path,
			recursive,
		}: {
			path: string;
			recursive: boolean;
		}) => {
			const node = nodes.get(path);
			if (!node) throw trpcError("Not found", "NOT_FOUND");
			const children = [...nodes.keys()].filter((k) =>
				k.startsWith(`${path}/`),
			);
			if (node.type === "dir" && children.length > 0 && !recursive)
				throw trpcError("The folder is not empty", "CONFLICT");
			for (const key of [path, ...children]) nodes.delete(key);
			return { ok: true };
		},
		archivePrepare: async ({
			dir,
			names,
		}: {
			dir: string;
			names: string[];
		}) => ({
			ticket: "T".repeat(22),
			name:
				names.length === 1
					? `${names[0]}.zip`
					: `${baseName(dir) || "files"}.zip`,
			entries: names.length,
			bytes: 10,
			size: 200,
			skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
		}),
	};
	const home = () => ({
		home: HOME,
		user: "user",
		maxUploadBytes: 1000,
		places: [
			{ id: "home", label: "Home", path: HOME, available: true, as: "login" },
			{
				id: "host",
				label: "Host (/)",
				path: "/",
				available: true,
				as: "login",
			},
			{
				id: "shares",
				label: "Shares",
				path: "/mnt/neo",
				available: true,
				as: "neo",
			},
			{
				id: "stacks",
				label: "Stacks",
				path: "/srv/stacks",
				available: false,
				as: "neo",
			},
		],
	});
	return { nodes, seed, calls, home };
}
