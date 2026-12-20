import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import {
	type ImageHarness,
	imageHarness,
	put,
} from "../docker/image-projects/test-support.js";
import { waitFor } from "../stacks/test-support.js";
import { appRouter } from "./index.js";

let h: ImageHarness;
beforeEach(() => {
	h = imageHarness();
});
afterEach(async () => {
	await h.close();
});

const signedOut = {
	session: null,
	services: {},
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

function signedIn(withImages = true): Context {
	return {
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: withImages
			? { stacks: h.service, jobs: h.jobs, imageProjects: h.images }
			: {},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const caller = (ctx: Context = signedIn()) => appRouter.createCaller(ctx);

const audit = () =>
	h.db.$client
		.prepare("select actor, action, target, detail from audit order by rowid")
		.all() as {
		actor: string;
		action: string;
		target: string;
		detail: string | null;
	}[];

describe("imageProjects router", () => {
	test("every procedure needs a session", async () => {
		const c = caller(signedOut);
		await expect(c.imageProjects.list()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			c.imageProjects.create({ name: "hello" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("without Docker the procedures answer UNAVAILABLE", async () => {
		await expect(caller(signedIn(false)).imageProjects.list()).rejects.toThrow(
			/Docker is not enabled/,
		);
	});

	test("create, list, get and builds round trip", async () => {
		const c = caller();
		const created = await c.imageProjects.create({ name: "hello" });
		expect(created).toMatchObject({ name: "hello", dockerfile: "Dockerfile" });
		expect((await c.imageProjects.list()).map((p) => p.name)).toEqual([
			"hello",
		]);
		expect((await c.imageProjects.get({ name: "hello" })).id).toBe(created.id);
		expect(await c.imageProjects.builds({ name: "hello" })).toEqual([]);
		await expect(c.imageProjects.get({ name: "nope" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	// M-13: the Assistant's file tools ask this on every call, so it must not run Docker
	test("exists answers from the store alone, without a Docker call", async () => {
		const c = caller();
		await c.imageProjects.create({ name: "hello" });
		let docker = 0;
		for (const name of ["images", "containers"] as const) {
			const original = h.host.docker[name].bind(h.host.docker) as () => unknown;
			(h.host.docker as unknown as Record<string, unknown>)[name] = (
				...args: unknown[]
			) => {
				docker += 1;
				return (original as (...a: unknown[]) => unknown)(...args);
			};
		}
		expect(await c.imageProjects.exists({ name: "hello" })).toEqual({
			exists: true,
			folder: null,
			app: false,
		});
		expect(await c.imageProjects.exists({ name: "nope" })).toEqual({
			exists: false,
			folder: null,
			app: false,
		});
		expect(docker).toBe(0);
		await expect(
			caller(signedOut).imageProjects.exists({ name: "hello" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("a name that is not valid is refused by the input schema", async () => {
		await expect(
			caller().imageProjects.create({ name: "My App" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("every change is audited and no build arg value reaches the audit", async () => {
		const c = caller();
		await c.imageProjects.create({ name: "hello" });
		put(join(h.dirs.projects, ".images", "hello"), {
			"docker/Dockerfile": "FROM alpine:3.20\n",
		});
		await c.imageProjects.update({
			name: "hello",
			dockerfile: "docker/Dockerfile",
			buildArgs: { API_TOKEN: "s3cr3t-build-value", VERSION: "1" },
		});
		await c.imageProjects.delete({ name: "hello" });
		const rows = audit();
		expect(rows.map((r) => [r.actor, r.action, r.target])).toEqual([
			["owner", "image.project.create", "hello"],
			["owner", "image.project.update", "hello"],
			["owner", "image.project.delete", "hello"],
		]);
		expect(JSON.stringify(rows)).not.toContain("s3cr3t-build-value");
		expect(rows[1]?.detail).toContain("API_TOKEN");
	});

	test("a refused delete is CONFLICT and is not audited as done", async () => {
		const c = caller();
		await c.imageProjects.create({ name: "hello" });
		const dir = join(h.dirs.base, "ctx");
		put(dir, { Dockerfile: "FROM debian:13-slim\n" });
		await h.host.docker.buildImage(
			{
				context: dir,
				dockerfile: "Dockerfile",
				tags: ["local/hello:latest"],
				buildArgs: {},
			},
			{},
		);
		await h.service.create({
			opId: "00000000-0000-4000-8000-0000000000aa",
			name: "shop",
			source: { kind: "inline" },
			compose:
				"services:\n  web:\n    image: local/hello:latest\n    pull_policy: never\n    command: sleep 3600\n",
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: true,
		} as never);
		await h.jobs.ended(
			h.jobs.list({ kind: "stack.deploy" })[0]?.id ?? "missing",
		);
		await expect(c.imageProjects.delete({ name: "hello" })).rejects.toThrow(
			/shop/,
		);
		expect(audit().map((r) => r.action)).toEqual(["image.project.create"]);
	});

	test("build queues a build and use-as-latest moves :latest; both are audited with the number and no build arg", async () => {
		const c = caller();
		await c.imageProjects.create({ name: "hello" });
		await c.imageProjects.update({
			name: "hello",
			dockerfile: "Dockerfile",
			buildArgs: { API_TOKEN: "s3cr3t-build-value" },
		});
		const first = await c.imageProjects.build({ name: "hello" });
		expect(first.number).toBe(1);
		await waitFor(
			() =>
				h.store.build(h.store.byName("hello")?.id ?? "", 1)?.state ===
				"succeeded",
			"build 1",
		);
		put(join(h.dirs.projects, ".images", "hello"), { "msg.txt": "two" });
		const second = await c.imageProjects.build({ name: "hello" });
		await waitFor(
			() =>
				h.store.build(h.store.byName("hello")?.id ?? "", 2)?.state ===
				"succeeded",
			"build 2",
		);
		expect(second.number).toBe(2);
		const list = await c.imageProjects.builds({ name: "hello" });
		expect(list.map((b) => [b.number, b.state, b.isLatest])).toEqual([
			[2, "succeeded", true],
			[1, "succeeded", false],
		]);
		const view = await c.imageProjects.useAsLatest({
			name: "hello",
			number: 1,
		});
		expect(view.latest?.number).toBe(1);
		await expect(
			c.imageProjects.useAsLatest({ name: "hello", number: 7 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const rows = audit();
		expect(rows.map((r) => [r.action, r.target, r.detail])).toEqual([
			["image.project.create", "hello", null],
			["image.project.update", "hello", expect.any(String)],
			["image.build", "local/hello", JSON.stringify({ number: 1 })],
			["image.build", "local/hello", JSON.stringify({ number: 2 })],
			["image.use-latest", "local/hello", JSON.stringify({ number: 1 })],
		]);
		expect(JSON.stringify(rows)).not.toContain("s3cr3t-build-value");
	});

	test("filesStatus is none before the first build, clean after it and changed after an edit", async () => {
		const c = caller();
		await expect(
			c.imageProjects.filesStatus({ name: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.imageProjects.create({ name: "hello" });
		expect(await c.imageProjects.filesStatus({ name: "hello" })).toEqual({
			state: "none",
			deployedRev: null,
			changed: 0,
			paths: [],
			note: null,
		});
		await c.imageProjects.build({ name: "hello" });
		await waitFor(
			() =>
				h.store.build(h.store.byName("hello")?.id ?? "", 1)?.state ===
				"succeeded",
			"build 1",
		);
		expect(await c.imageProjects.filesStatus({ name: "hello" })).toMatchObject({
			state: "clean",
			deployedRev: 1,
			changed: 0,
			paths: [],
		});
		const folder = join(h.dirs.projects, ".images", "hello");
		put(folder, { "msg.txt": "new", "compose.yaml": "services: {}\n" });
		writeFileSync(
			join(folder, "Dockerfile"),
			"FROM debian:13-slim\nRUN true\n",
		);
		const changed = await c.imageProjects.filesStatus({ name: "hello" });
		expect(changed).toMatchObject({ state: "changed", deployedRev: 1 });
		// nothing of an image project is left out of its snapshot: compose.yaml counts like any other file
		expect(changed.paths).toEqual(["Dockerfile", "compose.yaml", "msg.txt"]);
		expect(changed.changed).toBe(3);
	});

	test("filesStatus needs a session", async () => {
		await expect(
			caller(signedOut).imageProjects.filesStatus({ name: "hello" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("update refuses a Dockerfile that is not a plain file in the folder", async () => {
		const c = caller();
		await c.imageProjects.create({ name: "hello" });
		await expect(
			c.imageProjects.update({
				name: "hello",
				dockerfile: "../Dockerfile",
				buildArgs: {},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		writeFileSync(join(h.dirs.projects, "x.txt"), "x");
		await expect(
			c.imageProjects.update({
				name: "hello",
				dockerfile: "missing",
				buildArgs: {},
			}),
		).rejects.toBeInstanceOf(Error);
		expect(audit().map((r) => r.action)).toEqual(["image.project.create"]);
	});
});

test("NeoError is what the service throws", () => {
	expect(new NeoError("INVALID", "x").code).toBe("INVALID");
});
