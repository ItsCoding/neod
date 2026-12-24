import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	MemoryAgentContent,
	MemoryAgentFolder,
	MemoryAgentRights,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	startMemoryApp,
} from "../../../test/memory-app.js";
import { createLocalExecutor } from "../../files/executor.js";
import { FilesService } from "../../files/service.js";

// "Agent files" through the running app's calls. Made-up names and contents only.
let dir: string;
let app: MemoryApp;

const folder = () => join(dir, "files", "home", "user", "Agent files");

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-agent-app-"));
	mkdirSync(join(dir, "files", "home", "user"), { recursive: true });
	const files = new FilesService({
		user: "user",
		maxUploadBytes: 8 * 1024 * 1024,
		executor: createLocalExecutor({
			root: join(dir, "files"),
			home: "/home/user",
			user: "user",
		}),
	});
	app = await startMemoryApp(join(dir, "memory"), {
		appDeps: { files, memory: { dir: join(dir, "memory") } },
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const put = (name: string, content: string) => {
	mkdirSync(folder(), { recursive: true });
	writeFileSync(join(folder(), name), content);
};

describe("memory.agentFiles", () => {
	test("lists, reads and deletes, and writes an audit line without the name", async () => {
		put("MARKERplan.md", "<img src=x onerror=alert(1)>");
		const listed = await app.get<MemoryAgentFolder>("memory.agentFiles.list");
		expect(listed).toMatchObject({
			available: true,
			blocked: false,
			backedUp: false,
			bytes: 28,
			path: expect.stringMatching(/\/Agent files$/),
		});
		expect(listed.files).toEqual([
			expect.objectContaining({
				name: "MARKERplan.md",
				by: null,
				computer: null,
			}),
		]);
		expect(
			await app.get<MemoryAgentContent>("memory.agentFiles.read", {
				name: "MARKERplan.md",
			}),
		).toEqual({ text: "<img src=x onerror=alert(1)>" });
		await app.run("memory.agentFiles.delete", { name: "MARKERplan.md" });
		expect(
			(await app.get<MemoryAgentFolder>("memory.agentFiles.list")).files,
		).toEqual([]);
		const audit = JSON.stringify(
			app.h.db.$client.prepare("select * from audit").all(),
		);
		expect(audit).toContain("memory.agentFiles.delete");
		expect(audit).not.toContain("MARKERplan");
	});

	test("a folder that is a link is said to be blocked", async () => {
		mkdirSync(join(dir, "files", "home", "user", "other"));
		symlinkSync(join(dir, "files", "home", "user", "other"), folder());
		expect(
			await app.get<MemoryAgentFolder>("memory.agentFiles.list"),
		).toMatchObject({ blocked: true, files: [] });
	});

	test("a folder backup that holds it is said", async () => {
		app.h.db.$client
			.prepare(
				"insert into backup_item (id, kind, name, enabled, config, created_at, updated_at) values ('b', 'host-folders', 'home', 1, ?, ?, ?)",
			)
			.run(
				JSON.stringify({
					kind: "host-folders",
					paths: ["/home/user"],
					excludes: [],
				}),
				AT,
				AT,
			);
		expect(
			await app.get<MemoryAgentFolder>("memory.agentFiles.list"),
		).toMatchObject({ backedUp: true });
	});

	test("a computer may use the folder only once switched on, which asks for the password", async () => {
		const computer = await app.computer("laptop");
		const rights = () => app.get<MemoryAgentRights>("memory.agentFiles.rights");
		expect(await rights()).toEqual({
			assistant: true,
			computers: [{ id: computer.device, name: "laptop", allowed: false }],
		});
		await expect(
			app.run("memory.agentFiles.setComputer", {
				device: computer.device,
				allowed: true,
			}),
		).rejects.toThrow();
		await app.confirm();
		await app.run("memory.agentFiles.setComputer", {
			device: computer.device,
			allowed: true,
		});
		expect((await rights()).computers[0]?.allowed).toBe(true);
		await app.run("memory.agentFiles.setComputer", {
			device: computer.device,
			allowed: false,
		});
		await app.run("memory.agentFiles.setAssistant", { allowed: false });
		expect(await rights()).toMatchObject({
			assistant: false,
			computers: [{ allowed: false }],
		});
	});

	test("a signed-out call is refused", async () => {
		const res = await app.h.app.inject({
			method: "GET",
			url: "/trpc/memory.agentFiles.list",
		});
		expect(res.statusCode).toBeGreaterThanOrEqual(400);
	});
});
