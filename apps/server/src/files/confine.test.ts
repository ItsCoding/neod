import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_PROJECTS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createOps,
	IMAGE_PROJECTS_FOLDER,
	type Ops,
	withImageProjects,
} from "./ops.js";

// The roots helper (neo user) serves /mnt/neo, /srv/stacks and /var/lib/libvirt/images. The paths a request names are
// compared as strings (ops `confine`) and, after the links are resolved, against the folder they are named under. These
// tests build the three folders with links in them that lead to neo's state, to /etc and to another served folder.

const ROOTS = ["/mnt/neo", "/srv/stacks", "/var/lib/libvirt/images"];
const SPLIT = ["/mnt/neo", "/srv/stacks"];
const FOLDERS = {
	share: "/mnt/neo/share",
	stack: "/srv/stacks/web",
	image: "/var/lib/libvirt/images/vm",
} as const;

let base = "";
let ops: Ops;
const real = (path: string) => join(base, path);
const body = async function* (text = "") {
	if (text) yield Buffer.from(text);
};
const run = (request: Parameters<Ops["run"]>[0], text?: string) =>
	ops.run(request, body(text));

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-confine-"));
	for (const dir of [
		...Object.values(FOLDERS),
		"/var/lib/neo",
		"/etc",
		"/srv/stacks/other",
	])
		mkdirSync(real(dir), { recursive: true });
	writeFileSync(real("/var/lib/neo/secret.key"), "the key");
	writeFileSync(real("/etc/hostname"), "host\n");
	writeFileSync(real("/srv/stacks/other/compose.yaml"), "services: {}\n");
	for (const folder of Object.values(FOLDERS)) {
		writeFileSync(real(`${folder}/ok.txt`), "inside");
		mkdirSync(real(`${folder}/sub`));
		symlinkSync("ok.txt", real(`${folder}/in-link`));
		// links to neo's state, to /etc and to another served folder, as a NAS client or a container could plant them
		symlinkSync(real("/var/lib/neo/secret.key"), real(`${folder}/to-secret`));
		symlinkSync(real("/var/lib/neo"), real(`${folder}/to-neo-dir`));
		symlinkSync(real("/etc"), real(`${folder}/to-etc-dir`));
		symlinkSync(real("/etc/hostname"), real(`${folder}/to-etc-file`));
		symlinkSync(real("/etc/missing"), real(`${folder}/to-nothing-out`));
	}
	symlinkSync(
		real("/srv/stacks/other/compose.yaml"),
		real(`${FOLDERS.share}/to-stack-file`),
	);
	symlinkSync(real("/srv/stacks/other"), real(`${FOLDERS.share}/to-stack-dir`));
	symlinkSync(real(FOLDERS.share), real(`${FOLDERS.image}/to-share-dir`));
	// a second share and a second stack, and links that lead from one to the other (planted by a NAS client or a container)
	mkdirSync(real("/mnt/neo/share2/dir"), { recursive: true });
	writeFileSync(real("/mnt/neo/share2/payroll.txt"), "payroll");
	writeFileSync(real("/mnt/neo/share2/dir/inner.txt"), "inner");
	mkdirSync(real("/srv/stacks/db/data"), { recursive: true });
	writeFileSync(real("/srv/stacks/db/.env"), "SECRET=1");
	writeFileSync(real("/srv/stacks/db/data/table"), "rows");
	symlinkSync(
		real("/mnt/neo/share2/payroll.txt"),
		real("/mnt/neo/share/to-share2-file"),
	);
	symlinkSync(
		real("/mnt/neo/share2/dir"),
		real("/mnt/neo/share/to-share2-dir"),
	);
	symlinkSync(real("/mnt/neo/share2"), real("/mnt/neo/alias"));
	symlinkSync(real("/srv/stacks/db/.env"), real("/srv/stacks/web/to-db-env"));
	symlinkSync(real("/srv/stacks/db/data"), real("/srv/stacks/web/to-db-data"));
	ops = createOps({ root: base, user: "neo", allow: ROOTS, split: SPLIT });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const OUTSIDE = {
	message: "That link leads outside the served folders",
	code: "INVALID",
};

describe.each(Object.entries(FOLDERS))(
	"a link in the %s folder",
	(_, folder) => {
		const fileLinks = ["to-secret", "to-etc-file", "to-nothing-out"];
		const dirLinks = ["to-neo-dir", "to-etc-dir"];

		test.each(fileLinks)(
			"%s: read, download and write are refused, nothing changes",
			async (name) => {
				const path = `${folder}/${name}`;
				// a link to something that is not there is "not found" (nothing is created through it); the others are outside
				const refused = (p: Promise<unknown>) =>
					name === "to-nothing-out"
						? expect(p).rejects.toMatchObject({ code: "NOT_FOUND" })
						: expect(p).rejects.toMatchObject(OUTSIDE);
				await refused(run({ op: "read", path }));
				await refused(run({ op: "download", path }));
				await refused(
					run({ op: "write", path, token: "0:0", force: true, size: 3 }, "new"),
				);
				expect(readFileSync(real("/var/lib/neo/secret.key"), "utf8")).toBe(
					"the key",
				);
				expect(readFileSync(real("/etc/hostname"), "utf8")).toBe("host\n");
				expect(existsSync(real("/etc/missing"))).toBe(false);
			},
		);

		test.each(fileLinks)(
			"%s: an upload over it, with or without overwrite, is refused",
			async (name) => {
				for (const overwrite of [true, false]) {
					await expect(
						run(
							{
								op: "upload",
								dir: folder,
								name,
								size: 3,
								overwrite,
								maxBytes: 10,
							},
							"new",
						),
					).rejects.toBeTruthy();
				}
				expect(readFileSync(real("/var/lib/neo/secret.key"), "utf8")).toBe(
					"the key",
				);
				expect(readFileSync(real("/etc/hostname"), "utf8")).toBe("host\n");
				expect(existsSync(real("/etc/missing"))).toBe(false);
			},
		);

		test.each(dirLinks)(
			"%s: list, create, rename, delete, upload and a path through it are refused",
			async (name) => {
				const dir = `${folder}/${name}`;
				await expect(run({ op: "list", path: dir })).rejects.toMatchObject(
					OUTSIDE,
				);
				await expect(
					run({ op: "create", path: `${dir}/new`, kind: "file" }),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({ op: "create", path: `${dir}/newdir`, kind: "dir" }),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({ op: "rename", from: `${folder}/ok.txt`, to: `${dir}/moved` }),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({
						op: "rename",
						from: `${dir}/secret.key`,
						to: `${folder}/stolen`,
					}),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({ op: "remove", path: `${dir}/secret.key`, recursive: false }),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({ op: "remove", path: `${dir}/sub`, recursive: true }),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run(
						{
							op: "upload",
							dir,
							name: "up.txt",
							size: 3,
							overwrite: false,
							maxBytes: 10,
						},
						"new",
					),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({
						op: "read",
						path: `${dir}/${name === "to-neo-dir" ? "secret.key" : "hostname"}`,
					}),
				).rejects.toMatchObject(OUTSIDE);
				await expect(
					run({
						op: "stat",
						path: `${dir}/${name === "to-neo-dir" ? "secret.key" : "hostname"}`,
					}),
				).rejects.toMatchObject(OUTSIDE);
				expect(existsSync(real("/var/lib/neo/new"))).toBe(false);
				expect(existsSync(real("/etc/new"))).toBe(false);
				expect(existsSync(real("/var/lib/neo/up.txt"))).toBe(false);
				expect(readFileSync(real("/var/lib/neo/secret.key"), "utf8")).toBe(
					"the key",
				);
			},
		);

		test("a listing shows the links but does not look through them", async () => {
			const { result } = await run({ op: "list", path: folder });
			const entries = result.entries as {
				name: string;
				link: { kind: string } | null;
			}[];
			const kind = Object.fromEntries(
				entries.map((e) => [e.name, e.link?.kind]),
			);
			expect(kind["in-link"]).toBe("file");
			expect(kind["to-secret"]).toBe("other");
			expect(kind["to-neo-dir"]).toBe("other");
			expect(kind["to-etc-file"]).toBe("other");
		});

		test("the link itself can be renamed and deleted (that acts on the link, not on its target); links inside the folder still work", async () => {
			await run({
				op: "rename",
				from: `${folder}/to-secret`,
				to: `${folder}/renamed`,
			});
			await run({ op: "remove", path: `${folder}/renamed`, recursive: false });
			await run({
				op: "remove",
				path: `${folder}/to-neo-dir`,
				recursive: false,
			});
			expect(readFileSync(real("/var/lib/neo/secret.key"), "utf8")).toBe(
				"the key",
			);
			expect(existsSync(real("/var/lib/neo"))).toBe(true);
			const read = await run({ op: "read", path: `${folder}/in-link` });
			expect(read.result.kind).toBe("text");
			const saved = await run(
				{
					op: "write",
					path: `${folder}/in-link`,
					token: String(read.result.token),
					force: false,
					size: 3,
				},
				"new",
			);
			expect(saved.result.status).toBe("saved");
			expect(readFileSync(real(`${folder}/ok.txt`), "utf8")).toBe("new");
		});
	},
);

describe("a link into another served folder", () => {
	test("a link in a share to a stack file or folder is refused for every operation", async () => {
		const file = `${FOLDERS.share}/to-stack-file`;
		const dir = `${FOLDERS.share}/to-stack-dir`;
		await expect(run({ op: "read", path: file })).rejects.toMatchObject(
			OUTSIDE,
		);
		await expect(
			run(
				{ op: "write", path: file, token: "0:0", force: true, size: 3 },
				"bad",
			),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			run(
				{
					op: "upload",
					dir: FOLDERS.share,
					name: "to-stack-file",
					size: 3,
					overwrite: true,
					maxBytes: 10,
				},
				"bad",
			),
		).rejects.toBeTruthy();
		await expect(run({ op: "list", path: dir })).rejects.toMatchObject(OUTSIDE);
		await expect(
			run({ op: "remove", path: `${dir}/compose.yaml`, recursive: false }),
		).rejects.toMatchObject(OUTSIDE);
		expect(readFileSync(real("/srv/stacks/other/compose.yaml"), "utf8")).toBe(
			"services: {}\n",
		);
	});

	test("an image folder link to a share is refused too", async () => {
		await expect(
			run({ op: "list", path: `${FOLDERS.image}/to-share-dir` }),
		).rejects.toMatchObject(OUTSIDE);
	});

	test("a request can name each served folder itself, and a path outside them is refused by name", async () => {
		for (const root of ROOTS) {
			const { result } = await run({ op: "list", path: root });
			expect(Array.isArray(result.entries)).toBe(true);
		}
		await expect(
			run({ op: "stat", path: "/etc/hostname" }),
		).rejects.toMatchObject({
			message: "That place is not served here",
		});
	});

	test("a served folder that is missing is not found, not a link problem", async () => {
		rmSync(real("/mnt"), { recursive: true });
		await expect(run({ op: "list", path: "/mnt/neo" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			run({ op: "create", path: "/mnt/neo/x", kind: "file" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("a link from one share to another, or from one stack to another", () => {
	const cases = [
		{
			name: "share to share",
			dir: "/mnt/neo/share",
			file: "to-share2-file",
			folder: "to-share2-dir",
			fileOutside: "/mnt/neo/share2/payroll.txt",
			innerOutside: "/mnt/neo/share2/dir/inner.txt",
			content: "payroll",
		},
		{
			name: "stack to stack",
			dir: "/srv/stacks/web",
			file: "to-db-env",
			folder: "to-db-data",
			fileOutside: "/srv/stacks/db/.env",
			innerOutside: "/srv/stacks/db/data/table",
			content: "SECRET=1",
		},
	];
	test.each(cases)(
		"$name: read, write, replace-upload, list, create and delete through it are refused",
		async (c) => {
			const file = `${c.dir}/${c.file}`;
			const folder = `${c.dir}/${c.folder}`;
			await expect(run({ op: "read", path: file })).rejects.toMatchObject(
				OUTSIDE,
			);
			await expect(run({ op: "download", path: file })).rejects.toMatchObject(
				OUTSIDE,
			);
			await expect(
				run(
					{ op: "write", path: file, token: "0:0", force: true, size: 3 },
					"bad",
				),
			).rejects.toMatchObject(OUTSIDE);
			await expect(
				run(
					{
						op: "upload",
						dir: c.dir,
						name: c.file,
						size: 3,
						overwrite: true,
						maxBytes: 10,
					},
					"bad",
				),
			).rejects.toBeTruthy();
			await expect(run({ op: "list", path: folder })).rejects.toMatchObject(
				OUTSIDE,
			);
			await expect(
				run({ op: "create", path: `${folder}/new`, kind: "file" }),
			).rejects.toMatchObject(OUTSIDE);
			await expect(
				run({
					op: "remove",
					path: `${folder}/${c.innerOutside.split("/").pop()}`,
					recursive: false,
				}),
			).rejects.toMatchObject(OUTSIDE);
			await expect(
				run({ op: "remove", path: `${folder}/x`, recursive: true }),
			).rejects.toMatchObject(OUTSIDE);
			await expect(
				run({
					op: "read",
					path: `${folder}/${c.innerOutside.split("/").pop()}`,
				}),
			).rejects.toMatchObject(OUTSIDE);
			expect(readFileSync(real(c.fileOutside), "utf8")).toBe(c.content);
			expect(readFileSync(real(c.innerOutside), "utf8")).not.toBe("bad");
			expect(
				existsSync(real(`${c.fileOutside.replace(/[^/]*$/, "")}new`)),
			).toBe(false);
		},
	);

	test("the listing marks such links, and a share that is a link to another share is refused", async () => {
		const inShare = await run({ op: "list", path: "/mnt/neo/share" });
		const kinds = Object.fromEntries(
			(
				inShare.result.entries as {
					name: string;
					link: { kind: string } | null;
				}[]
			).map((e) => [e.name, e.link?.kind]),
		);
		expect(kinds["to-share2-file"]).toBe("other");
		expect(kinds["to-share2-dir"]).toBe("other");
		expect(kinds["in-link"]).toBe("file");
		const root = await run({ op: "list", path: "/mnt/neo" });
		const rootKinds = Object.fromEntries(
			(
				root.result.entries as { name: string; link: { kind: string } | null }[]
			).map((e) => [e.name, e.link?.kind]),
		);
		expect(rootKinds.alias).toBe("other");
		await expect(
			run({ op: "list", path: "/mnt/neo/alias" }),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			run({ op: "read", path: "/mnt/neo/alias/payroll.txt" }),
		).rejects.toMatchObject(OUTSIDE);
		// the shares themselves are still listed and entered
		const share2 = await run({ op: "list", path: "/mnt/neo/share2" });
		expect((share2.result.entries as unknown[]).length).toBe(2);
	});

	test("a share or stack that is not there is not found, and a new one can be made at the top", async () => {
		await expect(
			run({ op: "list", path: "/mnt/neo/nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			run({ op: "read", path: "/mnt/neo/nope/f.txt" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await run({ op: "create", path: "/srv/stacks/fresh", kind: "dir" });
		expect(existsSync(real("/srv/stacks/fresh"))).toBe(true);
	});
});

describe("a served folder itself", () => {
	test.each(ROOTS)("%s cannot be deleted, recursively or not", async (root) => {
		for (const recursive of [true, false]) {
			await expect(
				run({ op: "remove", path: root, recursive }),
			).rejects.toMatchObject({
				code: "INVALID",
				message: "A served folder itself cannot be deleted",
			});
		}
		expect(existsSync(real(root))).toBe(true);
	});
});

describe("a file dated before 1970", () => {
	test("reads and lists with a date of 0, not an error", async () => {
		const file = real(`${FOLDERS.share}/old.txt`);
		writeFileSync(file, "old");
		try {
			utimesSync(file, new Date(-86_400_000), new Date(-86_400_000));
			if (statSync(file).mtimeMs >= 0) return;
		} catch {
			return; // this file system cannot hold such a date
		}
		const read = await run({ op: "read", path: `${FOLDERS.share}/old.txt` });
		expect(read.result.mtime).toBe(0);
		const listed = await run({ op: "list", path: FOLDERS.share });
		const old = (
			listed.result.entries as { name: string; mtime: number }[]
		).find((e) => e.name === "old.txt");
		expect(old?.mtime).toBe(0);
	});
});

describe("image projects under /srv/stacks/.images are units of their own", () => {
	const IMAGES = "/srv/stacks/.images";
	let images: Ops;
	const runImages = (request: Parameters<Ops["run"]>[0], text?: string) =>
		images.run(request, body(text));

	beforeEach(() => {
		mkdirSync(real(`${IMAGES}/a/sub`), { recursive: true });
		mkdirSync(real(`${IMAGES}/b/sub`), { recursive: true });
		writeFileSync(real(`${IMAGES}/a/Dockerfile`), "FROM scratch\n");
		writeFileSync(real(`${IMAGES}/a/sub/in.txt`), "in a");
		writeFileSync(real(`${IMAGES}/b/Dockerfile`), "FROM busybox\n");
		writeFileSync(real(`${IMAGES}/b/sub/secret.txt`), "only b");
		symlinkSync(real(`${IMAGES}/b/Dockerfile`), real(`${IMAGES}/a/to-b-file`));
		symlinkSync(real(`${IMAGES}/b/sub`), real(`${IMAGES}/a/to-b-dir`));
		symlinkSync("Dockerfile", real(`${IMAGES}/a/own-link`));
		images = createOps({
			root: base,
			user: "neo",
			allow: ROOTS,
			split: withImageProjects(SPLIT, ["/srv/stacks"]),
		});
	});

	test("the helper adds the image folder to the split folders of the stacks folder only", () => {
		expect(withImageProjects(SPLIT, ["/srv/stacks"])).toEqual([
			"/mnt/neo",
			"/srv/stacks",
			"/srv/stacks/.images",
		]);
		expect(withImageProjects(SPLIT, [])).toEqual(SPLIT);
		expect(withImageProjects(["/mnt/neo"], ["/srv/stacks"])).toEqual([
			"/mnt/neo",
		]);
		expect(IMAGE_PROJECTS_FOLDER).toBe(IMAGE_PROJECTS.FOLDER);
	});

	test("a link in one project to a file or folder of another is refused, to its own files it works", async () => {
		await expect(
			runImages({ op: "read", path: `${IMAGES}/a/to-b-file` }),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			runImages({ op: "list", path: `${IMAGES}/a/to-b-dir` }),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			runImages({
				op: "read",
				path: `${IMAGES}/a/to-b-dir/secret.txt`,
			}),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			runImages(
				{
					op: "write",
					path: `${IMAGES}/a/to-b-file`,
					token: "0:0",
					force: true,
					size: 3,
				},
				"new",
			),
		).rejects.toMatchObject(OUTSIDE);
		expect(readFileSync(real(`${IMAGES}/b/Dockerfile`), "utf8")).toBe(
			"FROM busybox\n",
		);
		const own = await runImages({ op: "read", path: `${IMAGES}/a/own-link` });
		expect(own.result.kind).toBe("text");
	});

	test("tree and grep of a project do not look through a link into another project", async () => {
		await expect(
			runImages({
				op: "tree",
				path: `${IMAGES}/a/to-b-dir`,
				maxDepth: 2,
				maxEntries: 50,
			}),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			runImages({
				op: "grep",
				path: `${IMAGES}/a/to-b-dir`,
				pattern: "only",
				literal: true,
				glob: null,
				skip: [],
				maxMatches: 10,
				maxFileBytes: 1024,
			}),
		).rejects.toMatchObject(OUTSIDE);
		const found = await runImages({
			op: "grep",
			path: `${IMAGES}/a`,
			pattern: "only b",
			literal: true,
			glob: null,
			skip: [],
			maxMatches: 10,
			maxFileBytes: 1024,
		});
		expect(found.result.matches).toEqual([]);
	});

	test("the project folders themselves can be listed, made, renamed and deleted like stacks", async () => {
		const listed = await runImages({ op: "list", path: IMAGES });
		expect(
			(listed.result.entries as { name: string }[]).map((e) => e.name).sort(),
		).toEqual(["a", "b"]);
		await runImages({ op: "create", path: `${IMAGES}/c`, kind: "dir" });
		await runImages({ op: "rename", from: `${IMAGES}/c`, to: `${IMAGES}/d` });
		expect(existsSync(real(`${IMAGES}/d`))).toBe(true);
		await runImages({ op: "remove", path: `${IMAGES}/d`, recursive: false });
		expect(existsSync(real(`${IMAGES}/d`))).toBe(false);
		await runImages({ op: "stat", path: `${IMAGES}/a` });
	});

	test("a project folder that is a link out of .images is refused", async () => {
		symlinkSync(real("/etc"), real(`${IMAGES}/escape`));
		await expect(
			runImages({ op: "list", path: `${IMAGES}/escape` }),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			runImages({ op: "read", path: `${IMAGES}/escape/hostname` }),
		).rejects.toMatchObject(OUTSIDE);
	});

	test("a stack file or folder cannot be reached from a project, nor a project from a stack", async () => {
		symlinkSync(real("/srv/stacks/db/.env"), real(`${IMAGES}/a/to-env`));
		symlinkSync(real(`${IMAGES}/a/Dockerfile`), real("/srv/stacks/web/to-a"));
		await expect(
			runImages({ op: "read", path: `${IMAGES}/a/to-env` }),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			runImages({ op: "read", path: "/srv/stacks/web/to-a" }),
		).rejects.toMatchObject(OUTSIDE);
	});
});
