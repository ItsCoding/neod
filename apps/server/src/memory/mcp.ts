import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
	MEMORY_BODY_MAX,
	MEMORY_TOOL_NAMES,
	MEMORY_TOOLS,
	MemoryId,
	type MemoryToolName,
	MemoryZone,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { memoryAnswer, memoryDevice, memoryProject } from "../db/schema.js";
import type { AgentRights } from "./agent-files/rights.js";
import type { AgentFiles } from "./agent-files/store.js";
import { changedBy, toldContent, toldList } from "./agent-files/told.js";
import { answerInForce } from "./installation.js";
import type { Projects } from "./projects.js";
import { deviceScope, type SearchScope, shownName } from "./search.js";
import {
	MEMORY_INPUTS,
	type MemoryTools,
	rememberedText,
	type ToolScope,
} from "./tools.js";

// The memory tools for a connected computer: MCP over `POST /api/memory/device/mcp`, stateless, one request and one JSON
// answer. The guards of the device routes have run before. A computer reads its own projects and those it was given; it
// writes only into those it sends. Nothing of a call is logged.

export interface MemoryMcpDeps {
	db: Db;
	tools: MemoryTools;
	projects: Pick<Projects, "visible">;
	/** The shared folder, and which computers the owner lets use it. */
	agentFiles?: AgentFiles;
	rights?: Pick<AgentRights, "computer">;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

interface Answer {
	text: string;
	isError: boolean;
}

const refused = (text: string): Answer => ({ text, isError: true });

/**
 * The projects this computer sends to neod: those of its folders with such an answer in force, and in reach. In force: a
 * No or "Only facts" it gave since over another connection holds here too.
 */
const ownProjects = (
	db: Db,
	device: string,
	reach: readonly string[] | null,
	answers: ("yes" | "facts")[] = ["yes", "facts"],
) =>
	db
		.select({ project: memoryAnswer.projectId, answer: memoryAnswer.answer })
		.from(memoryAnswer)
		.where(eq(memoryAnswer.deviceId, device))
		.all()
		.filter((a) => {
			const own = answerInForce(db, a.project, device, a.answer);
			return (
				(answers as (string | null)[]).includes(own) &&
				reach?.includes(a.project)
			);
		})
		.map((a) => a.project);

/** A tool of the shared folder, for a computer the owner lets use it. */
async function fileTool(
	deps: MemoryMcpDeps,
	device: string,
	tool: Extract<MemoryToolName, `agent_files_${string}`>,
	input: unknown,
	read: SearchScope,
): Promise<Answer> {
	const reach = read.projects;
	const files = deps.agentFiles;
	if (!files || !deps.rights?.computer(device))
		return refused(
			"The owner has not allowed this computer to use Agent files (in neod: Memory, Computers).",
		);
	const ok = (text: string): Answer => ({ text, isError: false });
	const { name, text, offset, overwrite, project, preview, base } = input as {
		name: string;
		text?: string;
		offset?: number;
		overwrite?: boolean;
		project?: string;
		preview?: boolean;
		base?: string | null;
	};
	const computerName = (id: string) =>
		deps.db
			.select({ name: memoryDevice.name })
			.from(memoryDevice)
			.where(eq(memoryDevice.id, id))
			.get()?.name;
	switch (tool) {
		case "agent_files_list":
			return ok(toldList((await files.list()).files));
		case "agent_files_read": {
			const found = await files.read(name, offset);
			const about = await files.about(name);
			return ok(toldContent(found, changedBy(about, { device }, computerName)));
		}
	}
	// a change: the person at the computer was asked about what is there, and only a folder with a full Yes writes
	const writable =
		!!project && ownProjects(deps.db, device, reach, ["yes"]).includes(project);
	if (preview) {
		// the question names the project as neod keeps the file with it
		const kept =
			writable &&
			deps.db
				.select({ id: memoryProject.id, name: memoryProject.name })
				.from(memoryProject)
				.where(eq(memoryProject.id, project))
				.get();
		return ok(
			JSON.stringify({
				...(await files.now(name)),
				...(kept && { project: shownName(read, kept) }),
			}),
		);
	}
	if (base === undefined || !project || !writable)
		return refused(
			"Nothing was changed: a computer changes Agent files only from a folder with a full Yes, after asking the person there.",
		);
	if (tool === "agent_files_delete") {
		await files.delete(name, base);
		return ok("Deleted.");
	}
	if (text === undefined) return refused("The input does not fit this tool.");
	const written = await files.write(
		name,
		text,
		{ by: "computer", device, project },
		overwrite === true,
		base,
	);
	return ok(`Written (${written.size} bytes).`);
}

/** One tool call of a computer. Never throws. */
export async function callMemoryTool(
	deps: MemoryMcpDeps,
	device: string,
	name: string,
	args: unknown,
): Promise<Answer> {
	const { db, tools } = deps;
	if (!(MEMORY_TOOL_NAMES as readonly string[]).includes(name))
		return refused("Unknown tool.");
	const tool = name as MemoryToolName;
	try {
		const parsed = MEMORY_INPUTS[tool].safeParse(args ?? {});
		if (!parsed.success) return refused("The input does not fit this tool.");
		// the plugin's, never the model's: the project the session is in, from which a project kept to itself is seen
		const from = MemoryId.safeParse(
			(args as { from_project?: unknown } | null)?.from_project,
		).data;
		const read: ToolScope = {
			...deviceScope(db, deps.projects, device, from),
			everywhere: false,
			device,
		};
		const input = parsed.data as never;
		const ok = (text: string): Answer => ({ text, isError: false });
		switch (tool) {
			case "memory_search":
				return ok(await tools.search(input, read));
			case "memory_read":
				return ok(await tools.read(input, read));
			case "memory_project":
				return ok(tools.project(input, read));
			case "memory_timeline": {
				// the plugin's, never the model's: the zone whose days the person there means
				const zone = MemoryZone.safeParse(
					(args as { zone?: unknown } | null)?.zone,
				).data;
				return ok(
					tools.timeline({ ...(parsed.data as object), zone } as never, read),
				);
			}
			case "agent_files_list":
			case "agent_files_read":
			case "agent_files_write":
			case "agent_files_delete":
				return await fileTool(deps, device, tool, input, read);
			case "memory_remember": {
				const { project } = input as { project?: string };
				if (!project)
					return refused("Name a project this computer sends to neod.");
				// its own folders with a Yes or Only facts: a project it was given is read only
				const own = ownProjects(db, device, read.projects);
				return ok(
					rememberedText(
						tools.remember(
							input,
							{ ...read, projects: own },
							{ origin: "session", source: { type: "none", device } },
						),
						project,
					),
				);
			}
		}
	} catch (error) {
		if (error instanceof NeoError) return refused(error.message);
		// the kind of the error only: a message may hold a value or a path
		deps.log?.("memory: a tool call failed", {
			tool,
			code: (error as Error).name,
		});
		return refused("The tool failed.");
	}
}

/** Answers one MCP request of `device` on the raw response. */
export function createMemoryMcp(deps: MemoryMcpDeps) {
	return async (
		device: string,
		body: unknown,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		const server = new Server(
			{ name: "neod-memory", version: "1" },
			{ capabilities: { tools: {} } },
		);
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: MEMORY_TOOL_NAMES.map((name) => ({
				name,
				...MEMORY_TOOLS[name],
			})),
		}));
		server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
			const answer = await callMemoryTool(
				deps,
				device,
				params.name,
				params.arguments,
			);
			return {
				content: [{ type: "text" as const, text: answer.text }],
				isError: answer.isError,
			};
		});
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
			maxRequestBodySize: MEMORY_BODY_MAX,
		});
		response.setHeader("cache-control", "no-store");
		response.setHeader("x-content-type-options", "nosniff");
		response.once("close", () => {
			void transport.close().catch(() => undefined);
			void server.close().catch(() => undefined);
		});
		await server.connect(transport);
		await transport.handleRequest(request, response, body);
	};
}
