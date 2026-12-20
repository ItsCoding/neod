import type { FileEntry } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { trpcError } from "@/test/errors";
import type { FolderPlan } from "./folder-plan";
import {
	type FolderApi,
	FolderUploadError,
	inspect,
	rollback,
	type SendInput,
	uploadFolder,
} from "./folder-upload";
import { baseName, parentOf } from "./paths";

type Node = "dir" | "file";

/** A tiny file system behind the calls the upload makes. */
function fakeHost(initial: Record<string, Node> = {}) {
	const nodes = new Map<string, Node>(
		Object.entries({ "/dest": "dir", ...initial }),
	);
	const entry = (path: string): FileEntry => ({
		name: baseName(path),
		type: nodes.get(path) === "dir" ? "dir" : "file",
		size: 1,
		mtime: 1,
		mode: 0o644,
		link: null,
	});
	const api = {
		list: vi.fn(async (path: string) => {
			if (nodes.get(path) !== "dir") throw trpcError("Not found", "NOT_FOUND");
			return {
				entries: [...nodes.keys()]
					.filter((p) => parentOf(p) === path && p !== path)
					.map(entry),
			};
		}),
		create: vi.fn(async (path: string, kind: "file" | "dir") => {
			if (nodes.has(path)) throw trpcError("Already exists", "CONFLICT");
			if (nodes.get(parentOf(path)) !== "dir")
				throw trpcError("Not found", "NOT_FOUND");
			nodes.set(path, kind);
		}),
		stat: vi.fn(async (path: string) => {
			if (!nodes.has(path)) throw trpcError("Not found", "NOT_FOUND");
			return entry(path);
		}),
		remove: vi.fn(async (path: string) => {
			if ([...nodes.keys()].some((p) => p.startsWith(`${path}/`)))
				throw trpcError("The folder is not empty", "CONFLICT");
			if (!nodes.delete(path)) throw trpcError("Not found", "NOT_FOUND");
		}),
	} satisfies FolderApi;
	return { nodes, api };
}

const file = (text = "x") => new File([text], "f");
function plan(...paths: string[]): FolderPlan {
	const items: FolderPlan["items"] = [];
	const seen = new Set<string>();
	let files = 0;
	let dirs = 0;
	let bytes = 0;
	for (const path of paths) {
		const segments = path.split("/");
		const dir = path.endsWith("/");
		const parts = dir ? segments.slice(0, -1) : segments;
		for (let i = 1; i < parts.length; i++) {
			const key = parts.slice(0, i).join("/");
			if (!seen.has(key)) {
				seen.add(key);
				items.push({ segments: parts.slice(0, i), dir: true });
				dirs += 1;
			}
		}
		if (dir) {
			if (!seen.has(parts.join("/"))) {
				seen.add(parts.join("/"));
				items.push({ segments: parts, dir: true });
				dirs += 1;
			}
		} else {
			items.push({ segments: parts, dir: false, file: file("12345") });
			files += 1;
			bytes += 5;
		}
	}
	return { name: paths[0]?.split("/")[0] ?? "", items, files, dirs, bytes };
}

function sender(options: { failOn?: string; hang?: boolean } = {}) {
	const sent: Array<Pick<SendInput, "dir" | "name" | "overwrite">> = [];
	const send = vi.fn(async (input: SendInput) => {
		const path = `${input.dir}/${input.name}`;
		if (options.hang) {
			await new Promise<void>((_, reject) =>
				input.signal.addEventListener(
					"abort",
					() => reject(new Error("Cancelled")),
					{
						once: true,
					},
				),
			);
		}
		if (options.failOn && path.endsWith(options.failOn))
			throw new Error("The connection broke off.");
		input.onProgress(input.file.size);
		sent.push({ dir: input.dir, name: input.name, overwrite: input.overwrite });
	});
	return { send, sent };
}

describe("uploading a folder into a folder that has nothing of it", () => {
	it("makes the folders top down, sends every file once, and reports the progress", async () => {
		const host = fakeHost();
		const p = plan(
			"site/index.html",
			"site/css/a.css",
			"site/css/deep/b.css",
			"site/empty/",
		);
		const inspection = await inspect("/dest", p, host.api);
		expect(inspection.dirs.size + inspection.files.size).toBe(0);
		// nothing there: one listing of the destination, none below
		expect(host.api.list).toHaveBeenCalledTimes(1);
		const { send, sent } = sender();
		const progress = vi.fn();
		const made = await uploadFolder({
			dest: "/dest",
			plan: p,
			inspection,
			replace: false,
			api: host.api,
			send,
			signal: new AbortController().signal,
			onProgress: progress,
		});
		expect(host.api.create.mock.calls.map((c) => c[0])).toEqual([
			"/dest/site",
			"/dest/site/css",
			"/dest/site/css/deep",
			"/dest/site/empty",
		]);
		expect(sent.map((s) => `${s.dir}/${s.name}`).sort()).toEqual(
			[
				"/dest/site/index.html",
				"/dest/site/css/a.css",
				"/dest/site/css/deep/b.css",
			].sort(),
		);
		expect(sent.every((s) => !s.overwrite)).toBe(true);
		expect(made.files).toHaveLength(3);
		expect(made.dirs).toHaveLength(4);
		const last = progress.mock.calls.at(-1)?.[0];
		expect(last).toEqual({ files: 3, bytes: 15 });
	});
});

describe("a folder that is partly there already", () => {
	const existing = {
		"/dest/site": "dir",
		"/dest/site/index.html": "file",
		"/dest/site/css": "dir",
	} as const;

	it("finds the folders and the files that would be replaced", async () => {
		const host = fakeHost(existing);
		const found = await inspect(
			"/dest",
			plan("site/index.html", "site/css/a.css", "site/new/n.txt"),
			host.api,
		);
		expect([...found.dirs].sort()).toEqual(["/dest/site", "/dest/site/css"]);
		expect([...found.files]).toEqual(["/dest/site/index.html"]);
		expect(found.clash).toBeUndefined();
	});

	it("Replace sends the taken ones over the old, and does not make the folders again", async () => {
		const host = fakeHost(existing);
		const p = plan("site/index.html", "site/css/a.css");
		const inspection = await inspect("/dest", p, host.api);
		const { send, sent } = sender();
		const made = await uploadFolder({
			dest: "/dest",
			plan: p,
			inspection,
			replace: true,
			api: host.api,
			send,
			signal: new AbortController().signal,
			onProgress: () => {},
		});
		expect(host.api.create).not.toHaveBeenCalled();
		expect(sent.find((s) => s.name === "index.html")?.overwrite).toBe(true);
		expect(sent.find((s) => s.name === "a.css")?.overwrite).toBe(false);
		expect(made).toMatchObject({ replaced: 1, skipped: 0, dirs: [] });
		expect(made.files).toEqual(["/dest/site/css/a.css"]);
	});

	it("Skip leaves the taken ones alone and still counts them as done", async () => {
		const host = fakeHost(existing);
		const p = plan("site/index.html", "site/css/a.css");
		const inspection = await inspect("/dest", p, host.api);
		const { send, sent } = sender();
		const progress = vi.fn();
		const made = await uploadFolder({
			dest: "/dest",
			plan: p,
			inspection,
			replace: false,
			api: host.api,
			send,
			signal: new AbortController().signal,
			onProgress: progress,
		});
		expect(sent.map((s) => s.name)).toEqual(["a.css"]);
		expect(made).toMatchObject({ skipped: 1, replaced: 0 });
		expect(progress.mock.calls.at(-1)?.[0]).toEqual({ files: 2, bytes: 10 });
	});

	it("a file where a folder must go, and a folder where a file must go, cannot be made", async () => {
		const a = await inspect(
			"/dest",
			plan("site/x/y.txt"),
			fakeHost({ "/dest/site": "dir", "/dest/site/x": "file" }).api,
		);
		expect(a.clash).toMatch(/“x” exists in \/dest\/site and is not a folder/);
		const b = await inspect(
			"/dest",
			plan("site/x"),
			fakeHost({ "/dest/site": "dir", "/dest/site/x": "dir" }).api,
		);
		expect(b.clash).toMatch(/A folder named “x” exists/);
	});

	it("a listing that fails for another reason than 'not there' is an error, not a guess", async () => {
		const host = fakeHost(existing);
		host.api.list.mockRejectedValueOnce(
			trpcError("Permission denied for user", "FORBIDDEN"),
		);
		await expect(inspect("/dest", plan("site/a"), host.api)).rejects.toThrow(
			/Permission denied/,
		);
	});
});

describe("a folder made by someone else meanwhile", () => {
	it("is fine when it is a folder, and an error when it is not", async () => {
		const host = fakeHost();
		const p = plan("t/a.txt");
		const inspection = await inspect("/dest", p, host.api);
		host.nodes.set("/dest/t", "dir"); // appears after the look
		const { send } = sender();
		const made = await uploadFolder({
			dest: "/dest",
			plan: p,
			inspection,
			replace: false,
			api: host.api,
			send,
			signal: new AbortController().signal,
			onProgress: () => {},
		});
		expect(made.dirs).toEqual([]);
		expect(made.files).toEqual(["/dest/t/a.txt"]);

		const other = fakeHost();
		const q = plan("u/a.txt");
		const look = await inspect("/dest", q, other.api);
		other.nodes.set("/dest/u", "file");
		await expect(
			uploadFolder({
				dest: "/dest",
				plan: q,
				inspection: look,
				replace: false,
				api: other.api,
				send: sender().send,
				signal: new AbortController().signal,
				onProgress: () => {},
			}),
		).rejects.toBeInstanceOf(FolderUploadError);
	});
});

describe("a failure or a cancel in the middle", () => {
	const run = async (
		host: ReturnType<typeof fakeHost>,
		send: ReturnType<typeof sender>["send"],
		signal = new AbortController().signal,
	) => {
		const p = plan("t/a", "t/b", "t/sub/c", "t/sub/d");
		const inspection = await inspect("/dest", p, host.api);
		return uploadFolder({
			dest: "/dest",
			plan: p,
			inspection,
			replace: true,
			api: host.api,
			send,
			signal,
			onProgress: () => {},
			parallel: 1,
		});
	};

	it("stops at the first failed file and says what had been made", async () => {
		const host = fakeHost();
		const { send, sent } = sender({ failOn: "t/sub/c" });
		const error = await run(host, send).catch((e) => e);
		expect(error).toBeInstanceOf(FolderUploadError);
		expect(error.message).toBe("The connection broke off.");
		expect(error.aborted).toBe(false);
		expect(error.made.files).toEqual(["/dest/t/a", "/dest/t/b"]);
		expect(error.made.dirs).toEqual(["/dest/t", "/dest/t/sub"]);
		// nothing was started after the failure
		expect(sent.map((s) => s.name)).toEqual(["a", "b"]);
		expect(send).toHaveBeenCalledTimes(3);
	});

	it("a cancel breaks off the file on its way and is told as cancelled", async () => {
		const host = fakeHost();
		const controller = new AbortController();
		const { send } = sender({ hang: true });
		const running = run(host, send, controller.signal);
		await vi.waitFor(() => expect(send).toHaveBeenCalled());
		controller.abort();
		const error = await running.catch((e) => e);
		expect(error).toBeInstanceOf(FolderUploadError);
		expect(error.aborted).toBe(true);
		expect(error.made.dirs).toEqual(["/dest/t", "/dest/t/sub"]);
		expect(error.made.files).toEqual([]);
	});

	it("rollback removes the new files and the new folders, deepest first, and nothing else", async () => {
		const host = fakeHost({ "/dest/t": "dir" });
		// /dest/t was there already; a is replaced, b and sub/c are new
		host.nodes.set("/dest/t/a", "file");
		const { send } = sender({ failOn: "t/sub/d" });
		const error = await run(host, send).catch((e) => e);
		expect(error.made.replaced).toBe(1);
		const result = await rollback(error.made, host.api);
		expect(result).toEqual({ removed: 3, left: [] });
		expect([...host.nodes.keys()].sort()).toEqual([
			"/dest",
			"/dest/t",
			"/dest/t/a",
		]);
	});

	it("rollback never deletes a folder that something else has put a file in", async () => {
		const host = fakeHost();
		const { send } = sender({ failOn: "t/sub/d" });
		const error = await run(host, send).catch((e) => e);
		host.nodes.set("/dest/t/sub/theirs", "file");
		const result = await rollback(error.made, host.api);
		expect(result.left.sort()).toEqual(["/dest/t", "/dest/t/sub"]);
		expect(host.nodes.has("/dest/t/sub/theirs")).toBe(true);
	});

	it("rollback counts what is gone already as removed, and reports what it may not remove", async () => {
		const host = fakeHost();
		host.api.remove.mockImplementation(async (path: string) => {
			if (path === "/dest/t/b")
				throw trpcError("Permission denied for user", "FORBIDDEN");
			throw trpcError("Not found", "NOT_FOUND");
		});
		const result = await rollback(
			{
				files: ["/dest/t/a", "/dest/t/b"],
				dirs: ["/dest/t"],
				replaced: 0,
				skipped: 0,
			},
			host.api,
		);
		expect(result).toEqual({ removed: 2, left: ["/dest/t/b"] });
	});
});
