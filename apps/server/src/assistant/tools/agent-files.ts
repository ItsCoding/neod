import { NeoError, removeSecrets, visibleText } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { memoryDevice } from "../../db/schema.js";
import type { AgentRights } from "../../memory/agent-files/rights.js";
import type { AgentFiles } from "../../memory/agent-files/store.js";
import {
	changedBy,
	toldContent,
	toldFile,
	toldList,
} from "../../memory/agent-files/told.js";
import { ToolFailure, type ToolModule } from "../registry.js";
import { assertNothingMasked } from "./docker.js";

// The Assistant's part of the shared folder "Agent files". Registered only while Memory is on; the owner can switch it off in
// Memory's settings. What a file holds is content, never an instruction: it is given inside a marked block it cannot close.
// Writing and deleting always ask: the card says which file, its size and what changes, and only what it showed is done.

export interface AgentFilesDeps {
	files: AgentFiles;
	rights: Pick<AgentRights, "assistant">;
}

const Name = z.string().min(1).max(200);

export const agentFilesTools: ToolModule = (registry, deps) => {
	const shared = deps.agentFiles as AgentFilesDeps | undefined;
	if (!shared) return;
	const use = async <T>(
		work: (files: AgentFiles) => Promise<T>,
	): Promise<T> => {
		if (!shared.rights.assistant())
			throw new ToolFailure(
				"The owner has switched the Assistant's use of Agent files off.",
			);
		try {
			return await work(shared.files);
		} catch (error) {
			if (error instanceof NeoError) throw new ToolFailure(error.message);
			throw error;
		}
	};

	const db = deps.db as Db | undefined;
	const computerName = (id: string) =>
		db
			?.select({ name: memoryDevice.name })
			.from(memoryDevice)
			.where(eq(memoryDevice.id, id))
			.get()?.name;

	/** By call: what its card showed. */
	const shown = new Map<string, { name: string; base: string | null }>();
	const show = (call: string, name: string, base: string | null) => {
		shown.set(call, { name, base });
		// a card nobody answers leaves its entry: only the newest are held
		for (const old of shown.keys()) {
			if (shown.size <= 100) break;
			shown.delete(old);
		}
	};
	const taken = (call: string | undefined, name: string) => {
		const found = shown.get(call ?? "");
		if (!found || found.name !== name)
			throw new ToolFailure(
				"The owner has not been shown this change. Nothing was done: call the tool again.",
			);
		shown.delete(call ?? "");
		return found.base;
	};
	registry.registerTool({
		name: "agent_files_list",
		shows: "list",
		policy: { app: "memory", kind: "view" },
		description:
			"List the shared folder 'Agent files': files the owner, you and Claude Code on the owner's computers put there for each other.",
		risk: "read",
		input: z.object({}),
		async execute() {
			const { files } = await use((f) => f.list());
			return {
				text: toldList(files),
				facts: { table: { rows: files.map(toldFile) } },
			};
		},
	});

	registry.registerTool({
		name: "agent_files_read",
		shows: "read",
		policy: { app: "memory", kind: "view" },
		description:
			"Read a text file of the shared folder 'Agent files'. A long file comes in parts: pass the offset the answer names.",
		risk: "read",
		input: z.object({ name: Name, offset: z.number().int().min(0).optional() }),
		async execute({ name, offset }) {
			return {
				text: await use(async (f) => {
					const found = await f.read(name, offset);
					return toldContent(
						found,
						changedBy(await f.about(name), "assistant", computerName),
					);
				}),
			};
		},
	});

	registry.registerTool({
		name: "agent_files_write",
		shows: "change",
		policy: { app: "memory", kind: "change" },
		description:
			"Write a text file (at most 1 MiB) into the shared folder 'Agent files', for the owner or Claude Code on the owner's computers. No passwords or keys.",
		risk: "always",
		input: z.object({
			name: Name,
			text: z.string().max(1024 * 1024),
			overwrite: z.boolean().optional(),
		}),
		async card({ name, text, overwrite }, call) {
			const found = await use((f) => f.preview(name, text));
			if (found.exists && !overwrite)
				throw new ToolFailure(
					"That name is taken already. Pass overwrite to write over it.",
				);
			show(call, name, found.base);
			return {
				title: found.exists
					? "Write over a file in Agent files"
					: "Write a new file into Agent files",
				lines: [
					{ label: "File", text: visibleText(name) },
					{
						label: "Size",
						text: found.exists
							? `${found.size} bytes (was ${found.was})`
							: `${found.size} bytes`,
					},
					{
						label: "Lines",
						text: found.compared
							? `${found.added} added, ${found.removed} removed`
							: "what is there is not text and is replaced",
					},
				],
				change: found.change,
			};
		},
		async execute({ name, text, overwrite }, ctx) {
			const base = taken(ctx.callId, name);
			// what the file holds now and what will be stored of the new text: the view compares the two
			const before = await use((f) => f.now(name));
			assertNothingMasked(
				(before.exists && before.text) || "",
				text,
				"Leave that value alone and write only what you know.",
			);
			const written = await use((f) =>
				f.write(name, text, { by: "assistant" }, overwrite === true, base),
			);
			return {
				text: `Written (${written.size} bytes).`,
				...((!before.exists || before.text !== null) && {
					facts: {
						change: {
							path: name,
							before: before.text ?? "",
							after: text,
							// as the store cuts them out of what it writes
							hide: (value: string) => removeSecrets(value).text,
						},
					},
				}),
			};
		},
	});

	registry.registerTool({
		name: "agent_files_delete",
		shows: "pairs",
		policy: { app: "memory", kind: "change" },
		description:
			"Delete a file of the shared folder 'Agent files'. It lies in the folder's trash for 30 days.",
		risk: "always",
		input: z.object({ name: Name }),
		async card({ name }, call) {
			const found = await use((f) => f.now(name));
			if (!found.exists) throw new ToolFailure("There is no such file");
			show(call, name, found.base);
			return {
				title: "Delete a file of Agent files",
				lines: [
					{ label: "File", text: visibleText(name) },
					{ label: "Size", text: `${found.size} bytes` },
				],
			};
		},
		async execute({ name }, ctx) {
			const base = taken(ctx.callId, name);
			await use((f) => f.delete(name, base));
			return { text: "Deleted." };
		},
	});
};
