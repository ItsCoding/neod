import {
	decideApproval,
	NeoError,
	type ToolResultView,
	type ToolRisk,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { asSchema } from "ai";
import { beforeEach, describe, expect, test } from "vitest";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
	ToolFailure,
} from "../registry.js";
import { buildView } from "../views/index.js";
import { imageTools } from "./images.js";

// The image project tools over a fake caller: what they ask `imageProjects.*` for, and what they tell the model.

type Caller = ToolCtx["caller"];

let calls: { name: string; input: unknown }[];
let answers: Record<string, (input: never) => unknown>;
let registry: ReturnType<typeof createRegistry>;

const project = (over: Record<string, unknown> = {}) => ({
	id: "p1",
	name: "hello",
	dockerfile: "Dockerfile",
	buildArgs: { API_TOKEN: "s3cr3t-build-value", VERSION: "1" },
	createdAt: 1,
	updatedAt: 1,
	latest: null,
	baseImage: null,
	staleStacks: [],
	...over,
});
const build = (over: Record<string, unknown> = {}) => ({
	id: "b1",
	number: 2,
	state: "running",
	startedAt: 1,
	finishedAt: null,
	imageId: null,
	sizeBytes: null,
	jobId: "abcdefghijkl",
	error: null,
	isLatest: false,
	filesNote: null,
	...over,
});

function caller(): Caller {
	const call =
		(name: string, fallback: (input: never) => unknown) =>
		async (input: never) => {
			calls.push({ name, input });
			return (answers[name] ?? fallback)(input);
		};
	return {
		imageProjects: {
			list: call("imageProjects.list", () => []),
			create: call("imageProjects.create", ({ name }: { name: string }) =>
				project({ name }),
			),
			build: call("imageProjects.build", () => build()),
			useAsLatest: call("imageProjects.useAsLatest", () =>
				project({ latest: { number: 1, imageId: "sha256:abc" } }),
			),
		},
	} as unknown as Caller;
}

const toolCtx = (): ToolCtx => ({
	chatId: "chat1",
	runId: "run1",
	signal: new AbortController().signal,
	caller: caller(),
	audit: () => undefined,
	access: () => undefined,
	machines: {
		granted: () => false,
		created: () => undefined,
		active: () => undefined,
		setActive: () => undefined,
	},
	shots: { save: async () => ({ id: "s" }) },
	ownerControls: () => false,
	emit: () => undefined,
	web: { status: () => ({ scope: null, searchesLeft: 0, fetchesLeft: 0 }) },
});

const defOf = (name: string) => {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def;
};
const run = async (name: string, raw: unknown): Promise<string> => {
	const def = defOf(name);
	return (await def.execute(def.input.parse(raw), toolCtx())).text;
};
const riskOf = (name: string, raw: unknown): ToolRisk => {
	const def = defOf(name);
	const input = def.input.parse(raw);
	return typeof def.risk === "function" ? def.risk(input) : def.risk;
};
const failure = async (promise: Promise<unknown>): Promise<Error> => {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected a failure");
};
const refusal = (code: "NOT_FOUND" | "CONFLICT" | "INVALID", message: string) =>
	new TRPCError({
		code: "BAD_REQUEST",
		message,
		cause: new NeoError(code, message),
	});

beforeEach(() => {
	calls = [];
	answers = {};
	registry = createRegistry();
	registerToolModules(registry, {}, [imageTools]);
});

describe("image_projects_list", () => {
	test("is a read, and lists each project with its Dockerfile, latest build, base image and stale stacks", async () => {
		expect(riskOf("image_projects_list", {})).toBe("read");
		answers["imageProjects.list"] = () => [
			project({
				latest: { number: 3, imageId: "sha256:abc" },
				baseImage: { ref: "debian:13-slim", updateAvailable: true },
				staleStacks: ["shop", "blog"],
			}),
			project({ id: "p2", name: "tools", dockerfile: "docker/Dockerfile" }),
		];
		const out = await run("image_projects_list", {});
		expect(out).toContain("hello");
		expect(out).toContain("Dockerfile");
		expect(out).toContain("latest is build #3");
		expect(out).toContain("debian:13-slim");
		expect(out).toContain("newer image");
		expect(out).toContain("shop, blog");
		expect(out).toContain("tools");
		expect(out).toContain("docker/Dockerfile");
		expect(out).toContain("no build yet");
		// the scope to use with the file tools
		expect(out).toContain('{ "imageProject": "hello" }');
	});

	test("no value of a build arg is in the answer", async () => {
		answers["imageProjects.list"] = () => [project()];
		const out = await run("image_projects_list", {});
		expect(out).not.toContain("s3cr3t-build-value");
		expect(out).not.toContain("API_TOKEN");
	});

	test("no projects says so", async () => {
		expect(await run("image_projects_list", {})).toContain("No image projects");
	});
});

describe("image_project_create", () => {
	test("is a safe change; it creates the project and says which scope to use and that a starter Dockerfile exists", async () => {
		expect(riskOf("image_project_create", { name: "hello" })).toBe("safe");
		const out = await run("image_project_create", { name: "hello" });
		expect(calls).toEqual([
			{ name: "imageProjects.create", input: { name: "hello" } },
		]);
		expect(out).toContain('{ "imageProject": "hello" }');
		expect(out).toContain("starter Dockerfile");
		expect(out).toContain("files_edit");
	});

	test("a name that is not valid is refused by the input schema", () => {
		const def = defOf("image_project_create");
		for (const name of ["My App", ".images", "a/b", "", "UPPER"]) {
			expect(() => def.input.parse({ name }), name).toThrow();
		}
	});

	test("a refusal of the router comes back as its message", async () => {
		answers["imageProjects.create"] = () => {
			throw refusal("CONFLICT", "The image project hello already exists");
		};
		const error = await failure(run("image_project_create", { name: "hello" }));
		expect(error).toBeInstanceOf(ToolFailure);
		expect(error.message).toBe("The image project hello already exists");
	});
});

describe("image_build", () => {
	test("is a safe change; it queues the build and returns its number, state and job with the job_get hint", async () => {
		expect(riskOf("image_build", { name: "hello" })).toBe("safe");
		const out = await run("image_build", { name: "hello" });
		expect(calls).toEqual([
			{ name: "imageProjects.build", input: { name: "hello" } },
		]);
		expect(out).toContain("Build #2");
		expect(out).toContain("running");
		expect(out).toContain("abcdefghijkl");
		expect(out).toContain("job_get");
		expect(out).toContain("local/hello:latest");
	});

	test("a build that waits for another one has no job yet and says so", async () => {
		answers["imageProjects.build"] = () =>
			build({ state: "queued", jobId: null });
		const def = defOf("image_build");
		const { text: out, facts } = await def.execute(
			def.input.parse({ name: "hello" }),
			toolCtx(),
		);
		expect(facts).toEqual({
			job: {
				state: "waiting",
				said: ["It starts when the build before it is done."],
			},
		});
		expect(out).toContain("queued");
		expect(out).not.toContain("job_get abcdefghijkl");
		expect(out).toContain("another build");
	});

	test("an unknown project and a Dockerfile that is missing are the router's messages", async () => {
		answers["imageProjects.build"] = () => {
			throw refusal("NOT_FOUND", "The image project nope does not exist");
		};
		expect((await failure(run("image_build", { name: "nope" }))).message).toBe(
			"The image project nope does not exist",
		);
		answers["imageProjects.build"] = () => {
			throw refusal("INVALID", "The Dockerfile Dockerfile is not a file");
		};
		expect((await failure(run("image_build", { name: "hello" }))).message).toBe(
			"The Dockerfile Dockerfile is not a file",
		);
	});
});

describe("image_use_build", () => {
	test("is a safe change; it points :latest at the build and says which stacks run an older one", async () => {
		expect(riskOf("image_use_build", { name: "hello", number: 1 })).toBe(
			"safe",
		);
		answers["imageProjects.useAsLatest"] = () =>
			project({
				latest: { number: 1, imageId: "sha256:abc" },
				staleStacks: ["shop"],
			});
		const out = await run("image_use_build", { name: "hello", number: 1 });
		expect(calls).toEqual([
			{
				name: "imageProjects.useAsLatest",
				input: { name: "hello", number: 1 },
			},
		]);
		expect(out).toContain("local/hello:latest now points to build #1");
		expect(out).toContain("shop");
		expect(out).toContain("stack_deploy");
	});

	test("a build that failed or whose tag is gone is the router's message", async () => {
		answers["imageProjects.useAsLatest"] = () => {
			throw refusal(
				"CONFLICT",
				"The build #2 did not succeed or was removed, so it cannot be used as latest",
			);
		};
		const error = await failure(
			run("image_use_build", { name: "hello", number: 2 }),
		);
		expect(error.message).toContain("cannot be used as latest");
	});

	test("the number is a positive whole number", () => {
		const def = defOf("image_use_build");
		for (const number of [0, -1, 1.5, "2"]) {
			expect(() => def.input.parse({ name: "hello", number })).toThrow();
		}
	});
});

describe("the image tools as a whole", () => {
	test("no tool takes build args, so none can put a secret there", () => {
		for (const tool of registry.tools()) {
			const schema = JSON.stringify(asSchema(tool.input).jsonSchema);
			expect(schema, tool.name).not.toMatch(/buildArgs|build_args|args/i);
		}
	});

	test("every input is a JSON object schema, and no tool acts on a machine", () => {
		for (const tool of registry.tools()) {
			expect((asSchema(tool.input).jsonSchema as { type?: string }).type).toBe(
				"object",
			);
			expect(tool.machine).toBeUndefined();
		}
	});

	test("what the classes do at each level (owner decision 6)", () => {
		const decide = (name: string, raw: unknown) =>
			(["ask", "normal", "auto"] as const).map((level) =>
				decideApproval({
					level,
					risk: riskOf(name, raw),
					machineGranted: false,
				}),
			);
		expect(decide("image_projects_list", {})).toEqual(["run", "run", "run"]);
		for (const [name, raw] of [
			["image_project_create", { name: "hello" }],
			["image_build", { name: "hello" }],
			["image_use_build", { name: "hello", number: 1 }],
		] as const) {
			expect(decide(name, raw), name).toEqual(["ask", "run", "run"]);
		}
	});
});

describe("the table of image_projects_list", () => {
	test("takes a name and what the list says about it from the project", async () => {
		answers["imageProjects.list"] = () => [
			project({ name: "hello", staleStacks: ["shop", "blog"] }),
		];
		const def = registry.tool("image_projects_list");
		const result = await def?.execute({}, toolCtx());
		const view = buildView(
			"list",
			"image_projects_list",
			result?.text ?? "",
			result?.facts,
		) as Extract<ToolResultView, { kind: "list" }>;
		expect(view.rows).toHaveLength(1);
		expect(view.rows[0]?.[0]).toBe("hello");
		expect(view.rows[0]?.[1]).toContain("stacks on an older build: shop, blog");
	});
});
