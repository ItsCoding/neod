import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { asc, sql } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import { registryOf, toolCtx } from "../../../test/assistant-tool-kit.js";
import { type MemoryApp, startMemoryApp } from "../../../test/memory-app.js";
import type { Context } from "../../context.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { assistantMessage, memoryProject } from "../../db/schema.js";
import { imageHarness } from "../../docker/image-projects/test-support.js";
import { createLocalExecutor } from "../../files/executor.js";
import { withImageProjects } from "../../files/ops.js";
import { FilesService } from "../../files/service.js";
import { createAgentRights } from "../../memory/agent-files/rights.js";
import { createAgentFiles } from "../../memory/agent-files/store.js";
import { createFacts } from "../../memory/facts/store.js";
import { createFactKeys, createPageKeys } from "../../memory/keys.js";
import { createPages } from "../../memory/pages/store.js";
import { appendBlocks } from "../../memory/pages/test-notes.js";
import { createNotesStore } from "../../notes/store.js";
import { appRouter } from "../../routers/index.js";
import { SecretStore } from "../../secrets/store.js";
import type { Registry, ToolCtx, ToolDef } from "../registry.js";
import { agentFilesTools } from "../tools/agent-files.js";
import { filesTools } from "../tools/files.js";
import { withView } from "./index.js";
import { everyTool } from "./test-support.js";

// Every tool that changes a text, run for real: a secret planted in the text before and another in the text after, and
// neither is in the view of the change. Most run as a turn of the Assistant over the mock host; the file tools and those of
// "Agent files" run with a real file helper on a temporary folder and get the view the turn would add.

/** A text with a secret by name and one over several lines, and a line that must show, so that the two were compared. */
const planted = (side: "before" | "after") =>
	[
		`marker-${side}`,
		`password: zz-${side}-secret-11111`,
		"-----BEGIN OPENSSH PRIVATE KEY-----",
		`zz${side}KeyBody2222222222222222222222222`,
		`zz${side}KeyMore3333333333333333333333333`,
		"-----END OPENSSH PRIVATE KEY-----",
		"end",
	].join("\n");
const OLD = planted("before");
const NEW = planted("after");
const SECRETS = /zz-?(?:before|after)-?(?:secret|Key)/;

const MACHINE = "dev-debian-01";
const host = createHost({ NEO_HOST: "mock" });
let dir: string;
let app: MemoryApp;
const dataKey = randomBytes(32);

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-view-secrets-"));
	app = await startMemoryApp(join(dir, "memory"), {
		features: [
			"home",
			"machines",
			"terminal",
			"docker",
			"gateway",
			"memory",
			"assistant",
			"notes",
		],
		appDeps: { dataKey, host },
	});
});
afterAll(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const parts = () =>
	app.h.db
		.select()
		.from(assistantMessage)
		.orderBy(asc(sql`rowid`))
		.all()
		.flatMap((message) => message.content);

type Stored = {
	text?: string;
	view?: { kind: string; lines?: { type: string; text: string }[] };
};

/** One turn with one call, the owner allowing whatever asks; the call's stored output. */
async function call(
	name: string,
	input: Record<string, unknown>,
): Promise<Stored> {
	const chat = await app.session.createChat({ level: "auto" });
	app.h.fake.script([
		{ content: [{ type: "tool_use", name, input }] },
		{ content: [{ type: "text", text: "done" }] },
	] as never);
	let done = false;
	const sent = app.session.send(chat, { text: "Please." }).finally(() => {
		done = true;
	});
	while (!done) {
		for (const pending of app.h.assistant.service.approvals.pending())
			await app.session.mutate("assistant.approve", {
				chatId: pending.chatId,
				approvalId: pending.approvalId,
				decision: "allow",
			});
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	await sent;
	const part = parts()
		.filter((p) => p.type === `tool-${name}`)
		.at(-1);
	if (part?.state !== "output-available")
		throw new Error(`${name}: ${JSON.stringify(part)}`);
	return part.output as Stored;
}

/** The view of a change holds the plain lines of both sides that changed, and no secret of either. */
function check(output: Stored, shows: RegExp[]) {
	expect(output.view?.kind).toBe("change");
	const view = JSON.stringify(output.view);
	for (const line of shows) expect(view).toMatch(line);
	expect(view).not.toMatch(SECRETS);
	expect(output.text).not.toMatch(SECRETS);
}

const BOTH = [/marker-before/, /marker-after/];

/** Memory's page of a made-up project, with a paragraph of neod's and one the owner wrote that holds a secret. */
async function page() {
	app.h.db
		.insert(memoryProject)
		.values({ id: "p-shed", name: "shed", createdAt: app.h.clock.now })
		.run();
	const clock = () => app.h.clock.now;
	const secrets = new SecretStore(app.h.db, dataKey, clock);
	const facts = createFacts({
		db: app.h.db,
		keys: createFactKeys(secrets),
		clock,
	});
	const fact = facts.add({
		project: "p-shed",
		kind: "decision",
		text: "The shed is painted green.",
		level: "owner",
		origin: "app",
		source: { type: "none" },
		happenedAt: clock(),
	}).fact;
	if (!fact) throw new Error("no fact");
	const pages = createPages({
		db: app.h.db,
		keys: createPageKeys(secrets),
		facts,
		clock,
	});
	await call("memory_page_write", {
		project: "p-shed",
		paragraphs: [{ text: "marker-before shed.", facts: [fact.id] }],
	});
	const paragraph = pages.paragraphs({})[0];
	const note = pages.page(paragraph?.page ?? "")?.noteId ?? "";
	appendBlocks(createNotesStore(app.h.db, { clock }), note, [
		{ type: "p", children: [{ text: "password: zz-before-secret-11111" }] },
	]);
	return { fact, paragraph };
}

/** A call of a tool with its own harness (a real file helper on a temporary folder), with the view the turn adds. */
async function direct(
	registry: Registry,
	name: string,
	input: unknown,
	ctx: ToolCtx,
): Promise<Stored> {
	const def = registry.tool(name) as ToolDef<unknown>;
	await def.card?.(def.input.parse(input), ctx.callId ?? "", {
		caller: ctx.caller,
	});
	const result = await def.execute(def.input.parse(input), ctx);
	return withView(def.shows ?? "none", name, result, 0, (error) => {
		throw error;
	}) as Stored;
}

/** The file tools through the real routers and the real file helper, on an image project's folder. */
async function fileTools() {
	const h = imageHarness();
	onTestFinished(() => h.close());
	await h.images.create("hello");
	const files = new FilesService({
		user: "neo",
		maxUploadBytes: 1 << 20,
		places: [{ id: "stacks", label: "Stacks", path: "/projects" }],
		executor: createLocalExecutor({
			root: h.dirs.base,
			user: "neo",
			allow: ["/projects"],
			split: withImageProjects(["/projects"], ["/projects"]),
		}),
	});
	const registry = registryOf(filesTools);
	const caller = appRouter.createCaller({
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		assistant: { chatId: "chat1" },
		policy: { transportMode: () => "interim" },
		refusal: () => undefined,
		services: { jobs: h.jobs, imageProjects: h.images, files },
		deps: {
			db: h.db,
			clock: () => h.now.value,
			config: { origins: [], features: ["terminal"], version: "1" },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context);
	return (name: string, input: Record<string, unknown>) =>
		direct(
			registry,
			name,
			{ scope: { imageProject: "hello" }, ...input },
			toolCtx(caller),
		);
}

/** The tools of "Agent files" with the real file helper on a folder of the test. */
function agentFileTools() {
	const root = mkdtempSync(join(tmpdir(), "neo-view-secrets-agent-"));
	mkdirSync(join(root, "home", "user"), { recursive: true });
	const db = openDb(":memory:");
	runMigrations(db);
	onTestFinished(() => {
		db.$client.close();
		rmSync(root, { recursive: true, force: true });
	});
	const files = createAgentFiles({
		db,
		files: new FilesService({
			user: "user",
			maxUploadBytes: 8 * 1024 * 1024,
			executor: createLocalExecutor({ root, home: "/home/user", user: "user" }),
		}),
		clock: () => Date.now(),
	});
	const registry = registryOf(agentFilesTools, {
		db,
		agentFiles: { files, rights: createAgentRights(db, () => Date.now()) },
	});
	let calls = 0;
	return (input: Record<string, unknown>) =>
		direct(
			registry,
			"agent_files_write",
			input,
			toolCtx(undefined, { callId: `call-${++calls}` }),
		);
}

const SCENARIOS: Record<string, () => Promise<void>> = {
	async files_write() {
		const run = await fileTools();
		check(await run("files_write", { path: "a.txt", content: OLD }), [
			/marker-before/,
		]);
		check(await run("files_write", { path: "a.txt", content: NEW }), BOTH);
	},
	async files_edit() {
		const run = await fileTools();
		await run("files_write", { path: "b.txt", content: OLD });
		check(
			await run("files_edit", {
				path: "b.txt",
				oldString: OLD,
				newString: NEW,
			}),
			BOTH,
		);
	},
	async machine_file_write() {
		// the guest's shell, which finds a regular file under the name it was given
		vi.spyOn(host.vm, "guestExec").mockImplementation(async (_, req) => ({
			exitCode: 0,
			stdout: `${req.args.at(-1)}\n`,
			stderr: "",
			truncated: false,
		}));
		await host.vm.guestFileWrite(MACHINE, "/srv/a.txt", Buffer.from(OLD));
		check(
			await call("machine_file_write", {
				machine: MACHINE,
				path: "/srv/a.txt",
				content: NEW,
			}),
			BOTH,
		);
	},
	async agent_files_write() {
		// the store itself cuts secrets out of what it keeps: the old text is what it kept of OLD
		const run = agentFileTools();
		await run({ name: "plan.md", text: OLD });
		check(await run({ name: "plan.md", text: NEW, overwrite: true }), BOTH);
	},
	async notes_create() {
		check(await call("notes_create", { title: "Plan", text: OLD }), [
			/marker-before/,
		]);
	},
	async notes_edit() {
		const made = await call("notes_create", { title: "Log", text: OLD });
		const id = /([a-z0-9]{12})/.exec(made.text ?? "")?.[1];
		check(await call("notes_edit", { id, text: NEW, mode: "replace" }), BOTH);
	},
	async memory_page_write() {
		const { fact, paragraph } = await page();
		check(
			await call("memory_page_write", {
				page: paragraph?.page,
				paragraphs: [
					{
						text: "marker-after password: zz-after-secret-11111",
						facts: [fact.id],
						replaces: paragraph?.id,
					},
				],
			}),
			BOTH,
		);
	},
	async stack_update() {
		const compose = (side: "before" | "after", image: string) =>
			[
				"services:",
				"  web:",
				`    image: busybox:${image}`,
				`    # marker-${side}`,
				"    environment:",
				`      DB_PASSWORD: zz-${side}-secret-11111`,
				`      SIGNING_KEY: |`,
				...planted(side)
					.split("\n")
					.slice(2, 6)
					.map((line) => `        ${line}`),
				"",
			].join("\n");
		await call("stack_create", {
			name: "vault",
			source: { kind: "inline", compose: compose("before", "1.36") },
		});
		check(
			await call("stack_update", {
				name: "vault",
				compose: compose("after", "1.37"),
			}),
			BOTH,
		);
	},
};

describe("the views of the tools that change a text", () => {
	test("there is a scenario for each of them: a new one has to be given its own", () => {
		expect(Object.keys(SCENARIOS).sort()).toEqual(
			everyTool()
				.filter((tool) => tool.shows === "change")
				.map((tool) => tool.name)
				.sort(),
		);
	});

	test.each(Object.keys(SCENARIOS))(
		"%s stores no secret of either side",
		async (name) => {
			await SCENARIOS[name]?.();
		},
		20_000,
	);
});
