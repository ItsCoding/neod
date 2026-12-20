import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createOps, type Ops } from "./ops.js";
import type { HelperRequest } from "./protocol.js";

// I-3 (review 1): the login user's helper serves every path and follows links. A request may name the folder it is confined
// to (`confineTo`, the folder of a directory stack): the helper then treats that folder like a served folder of the roots
// helper, so a link inside it and a path outside it fail, whatever the operation.

let base = "";
let ops: Ops;
const real = (path: string) => join(base, path);
const FOLDER = "/srv/app";
const OUTSIDE = {
	message: "That link leads outside the served folders",
	code: "INVALID",
};
const NOT_SERVED = {
	message: "That place is not served here",
	code: "INVALID",
};
const body = async function* (text = "") {
	if (text) yield Buffer.from(text);
};
const run = (request: HelperRequest, text?: string) =>
	ops.run(request, body(text));
const confined = (request: HelperRequest): HelperRequest => ({
	...request,
	confineTo: FOLDER,
});
/** The answer's header and its body bytes, as one text. */
async function text(reply: Awaited<ReturnType<Ops["run"]>>): Promise<string> {
	const parts = [JSON.stringify(reply.result)];
	if (reply.body instanceof Uint8Array)
		parts.push(Buffer.from(reply.body).toString());
	else if (reply.body)
		for await (const chunk of reply.body)
			parts.push(Buffer.from(chunk).toString());
	return parts.join("\n");
}

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-confine-to-"));
	mkdirSync(real(`${FOLDER}/sub`), { recursive: true });
	mkdirSync(real("/home/user/.ssh"), { recursive: true });
	writeFileSync(real("/home/user/.ssh/id_ed25519"), "PRIVATE KEY");
	writeFileSync(real("/home/user/.bashrc"), "# rc\n");
	writeFileSync(real(`${FOLDER}/ok.txt`), "inside");
	writeFileSync(real(`${FOLDER}/sub/deep.txt`), "needle inside");
	writeFileSync(real("/home/user/outside.txt"), "needle outside");
	symlinkSync(real("/home/user"), real(`${FOLDER}/conf`));
	symlinkSync(real("/home/user/.ssh/id_ed25519"), real(`${FOLDER}/key`));
	symlinkSync("ok.txt", real(`${FOLDER}/in-link`));
	ops = createOps({ root: base, user: "neo" });
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

describe("a request that names the folder it is confined to", () => {
	test("without it the unconfined helper follows the link (what the confinement is for)", async () => {
		const reply = await run({
			op: "read",
			path: `${FOLDER}/conf/.ssh/id_ed25519`,
		});
		expect(await text(reply)).toContain("PRIVATE KEY");
	});

	test("a read through a link that leads out is refused, a read of an own file and of an own link works", async () => {
		for (const path of [`${FOLDER}/conf/.ssh/id_ed25519`, `${FOLDER}/key`]) {
			await expect(run(confined({ op: "read", path }))).rejects.toMatchObject(
				OUTSIDE,
			);
		}
		for (const path of [`${FOLDER}/ok.txt`, `${FOLDER}/in-link`]) {
			expect(await text(await run(confined({ op: "read", path })))).toContain(
				"inside",
			);
		}
	});

	test("a write through a link that leads out changes nothing outside", async () => {
		await expect(
			run(
				confined({
					op: "write",
					path: `${FOLDER}/conf/.bashrc`,
					token: "",
					force: true,
					size: 4,
				}),
				"evil",
			),
		).rejects.toMatchObject(OUTSIDE);
		expect(readFileSync(real("/home/user/.bashrc"), "utf8")).toBe("# rc\n");
	});

	test("a create, a rename, a remove and an upload through a link that leads out are refused", async () => {
		await expect(
			run(
				confined({
					op: "create",
					path: `${FOLDER}/conf/new.txt`,
					kind: "file",
				}),
			),
		).rejects.toMatchObject(OUTSIDE);
		expect(existsSync(real("/home/user/new.txt"))).toBe(false);
		await expect(
			run(
				confined({
					op: "remove",
					path: `${FOLDER}/conf/outside.txt`,
					recursive: false,
				}),
			),
		).rejects.toMatchObject(OUTSIDE);
		expect(existsSync(real("/home/user/outside.txt"))).toBe(true);
		await expect(
			run(
				confined({
					op: "rename",
					from: `${FOLDER}/ok.txt`,
					to: `${FOLDER}/conf/moved.txt`,
				}),
			),
		).rejects.toMatchObject(OUTSIDE);
		expect(existsSync(real("/home/user/moved.txt"))).toBe(false);
		await expect(
			run(
				confined({
					op: "upload",
					dir: `${FOLDER}/conf`,
					name: "up.txt",
					size: 2,
					overwrite: false,
					maxBytes: 100,
				}),
				"hi",
			),
		).rejects.toMatchObject(OUTSIDE);
		expect(existsSync(real("/home/user/up.txt"))).toBe(false);
	});

	test("list and tree do not look through a link that leads out, grep does not read what is behind one", async () => {
		await expect(
			run(confined({ op: "list", path: `${FOLDER}/conf` })),
		).rejects.toMatchObject(OUTSIDE);
		await expect(
			run(
				confined({
					op: "tree",
					path: `${FOLDER}/conf`,
					maxDepth: 2,
					maxEntries: 50,
				}),
			),
		).rejects.toMatchObject(OUTSIDE);
		const grep = await run(
			confined({
				op: "grep",
				path: FOLDER,
				pattern: "needle",
				literal: true,
				glob: null,
				skip: [],
				maxMatches: 10,
				maxFileBytes: 1024,
			}),
		);
		expect(await text(grep)).toContain("needle inside");
		expect(await text(grep)).not.toContain("needle outside");
	});

	test("a path outside the folder is not served, the folder itself and a path below it are", async () => {
		await expect(
			run(confined({ op: "read", path: "/home/user/.bashrc" })),
		).rejects.toMatchObject(NOT_SERVED);
		await expect(
			run(confined({ op: "read", path: `${FOLDER}-other/x` })),
		).rejects.toMatchObject(NOT_SERVED);
		expect(
			await text(await run(confined({ op: "list", path: FOLDER }))),
		).toContain("ok.txt");
		expect(
			await text(
				await run(confined({ op: "read", path: `${FOLDER}/sub/deep.txt` })),
			),
		).toContain("needle inside");
	});

	test("a confinement folder that is not a plain absolute path refuses the request", async () => {
		for (const confineTo of ["srv/app", "/srv/../etc", "", "/srv//app"]) {
			await expect(
				run({ op: "read", path: `${FOLDER}/ok.txt`, confineTo }),
			).rejects.toMatchObject({ code: "INVALID" });
		}
	});

	test("a helper that is already confined to served folders refuses a confinement folder outside them", async () => {
		const roots = createOps({
			root: base,
			user: "neo",
			allow: ["/srv/stacks"],
		});
		mkdirSync(real("/srv/stacks/x"), { recursive: true });
		writeFileSync(real("/srv/stacks/x/a.txt"), "a");
		await expect(
			roots.run(
				{ op: "read", path: `${FOLDER}/ok.txt`, confineTo: FOLDER },
				body(),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		const inside = await roots.run(
			{ op: "read", path: "/srv/stacks/x/a.txt", confineTo: "/srv/stacks/x" },
			body(),
		);
		expect(await text(inside)).toContain("a");
	});
});

// N-1 (review 2): the folder a request is confined to may itself be swapped for a link; the unit would then be the link's target.
describe("a confinement folder that is a link (N-1)", () => {
	test("is refused for every kind of request, also when the swap happens after an earlier request was served", async () => {
		// served while it is a folder
		expect(
			await text(await run(confined({ op: "read", path: `${FOLDER}/ok.txt` }))),
		).toContain("inside");
		// swapped for a link to a folder outside
		mkdirSync(real("/srv/other"), { recursive: true });
		writeFileSync(real("/srv/other/secret.txt"), "outside secret");
		rmSync(real(FOLDER), { recursive: true });
		symlinkSync(real("/srv/other"), real(FOLDER));
		for (const request of [
			{ op: "read", path: `${FOLDER}/secret.txt` },
			{ op: "list", path: FOLDER },
			{ op: "stat", path: `${FOLDER}/secret.txt` },
			{ op: "tree", path: FOLDER, maxDepth: 2, maxEntries: 10 },
		] as HelperRequest[]) {
			await expect(run(confined(request))).rejects.toMatchObject({
				code: "INVALID",
			});
		}
		await expect(
			run(
				confined({ op: "write", path: `${FOLDER}/new.txt`, size: 1 } as never),
				"x",
			),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(existsSync(real("/srv/other/new.txt"))).toBe(false);
		expect(readFileSync(real("/srv/other/secret.txt"), "utf8")).toBe(
			"outside secret",
		);
	});

	// final review I-1: the check looks at every level of the folder, not only its last name
	test("is refused when a folder above it is swapped for a link", async () => {
		expect(
			await text(await run(confined({ op: "read", path: `${FOLDER}/ok.txt` }))),
		).toContain("inside");
		mkdirSync(real("/elsewhere/app"), { recursive: true });
		writeFileSync(real("/elsewhere/app/secret.txt"), "outside secret");
		rmSync(real("/srv"), { recursive: true });
		symlinkSync(real("/elsewhere"), real("/srv"));
		for (const request of [
			{ op: "read", path: `${FOLDER}/secret.txt` },
			{ op: "list", path: FOLDER },
		] as HelperRequest[]) {
			await expect(run(confined(request))).rejects.toMatchObject({
				code: "INVALID",
				message: "The folder is a link, so it is not served here",
			});
		}
		await expect(
			run(
				confined({
					op: "write",
					path: `${FOLDER}/new.txt`,
					token: "",
					force: true,
					size: 1,
				}),
				"x",
			),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(existsSync(real("/elsewhere/app/new.txt"))).toBe(false);
	});

	test("a folder reached by its real path is served even when the mock root itself lies behind a link", async () => {
		// the temporary folder of macOS is /var/folders/..., a link to /private/var/...: the check compares real paths
		const linkedBase = `${base}-link`;
		symlinkSync(base, linkedBase);
		try {
			const viaLink = createOps({ root: linkedBase, user: "neo" });
			const reply = await viaLink.run(
				confined({ op: "read", path: `${FOLDER}/ok.txt` }),
				body(),
			);
			expect(await text(reply)).toContain("inside");
		} finally {
			rmSync(linkedBase, { force: true });
		}
	});
});
