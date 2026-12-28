import { NeoError } from "@neo/shared";
import { z } from "zod";
import { AppName, devContainerNameOf } from "../../apps/contract.js";
import { type AppService, EXEC_MAX_BYTES } from "../../apps/service.js";
import { TEMPLATE_IDS, TEMPLATE_RULES } from "../../apps/templates.js";
import { redact } from "../../jobs/redact.js";
import {
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { failureOf } from "./docker.js";
import { assertNoMark, hidden } from "./hidden.js";
import { boxIdOf, namesOtherBox, PlaceByName, placeOf } from "./machines.js";

// The Assistant's app tools (docs/superpowers/specs/2026-12-12-assistant-app-builder-design.md, section 3): `app_create`,
// `app_release` and `app_undo` go through the owner's session like every Docker tool (`ctx.caller.apps`, so the routers' guards and
// the network access policy stay in force); `container_exec` runs a command in a container and is the one tool here that does not
// call a router, so it declares its policy.
//
// The class of `container_exec` depends on the target: `safe` in the dev container of an app, `control` in any other, and in any
// other the network access policy asks for the host-terminal level (owner decision of 2026-12-13). The registry
// asks for a class before `execute`, synchronously, so the class is decided on the NAME (`<app>-dev-dev-1` of an app that exists:
// a store lookup) and then proven on the container itself before anything runs: its labels, its stack and its mounts
// (`AppService.isDevContainer`). A call that was classed `safe` and fails the proof runs nothing. A dev container that is addressed
// by its id is not recognised by name and is asked about like any other container (fail closed).

const EXEC_DEFAULT_SECONDS = 60;
const EXEC_MAX_SECONDS = 600;
const COMMAND_AUDIT_CHARS = 120;

const SAFE = "safe" as const;

const scopeOf = (name: string) => `{ "imageProject": "${name}" }`;

const ContainerRef = z
	.string()
	.regex(
		/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,
		"a container name or id (letters, digits, _ . -)",
	);

const ExecInput = z
	.object({
		container: ContainerRef.describe("The container's name (or id)"),
		// right after the container, so that a long command does not push it out of sight on the approval
		box: z
			.string()
			.min(1)
			.max(64)
			.optional()
			.describe(
				'The name of the box the container is on, or "this server". Needed whenever it is not on this server.',
			),
		command: z
			.string()
			.min(1)
			.max(8000)
			.optional()
			.describe(
				"A shell command line, run as /bin/sh -c. Or give argv instead.",
			),
		argv: z
			.array(z.string().max(4000))
			.min(1)
			.max(100)
			.optional()
			.describe(
				"The program and its arguments, run directly (not through a shell by you; the call itself needs /bin/sh in the container)",
			),
		timeoutSec: z.number().int().min(1).max(EXEC_MAX_SECONDS).optional(),
		workdir: z
			.string()
			.max(500)
			.regex(/^\/[^\0\r\n]*$/, "an absolute path")
			.optional(),
	})
	.refine(
		(input) => (input.command === undefined) !== (input.argv === undefined),
		{
			message: "Give either command or argv",
		},
	);
type ExecInput = z.infer<typeof ExecInput>;

const stream = (label: string, text: string, cut: boolean): string =>
	text.length > 0
		? `${label}${cut ? ` (cut at ${EXEC_MAX_BYTES / 1024} KiB)` : ""}:\n${hidden(text)}`
		: `${label}: (empty)`;

/** What a failed call becomes: a refusal the model may read, or the error as it is (the turn says "The tool failed."). */
async function respond(body: () => Promise<string>): Promise<ToolResult> {
	try {
		return { text: redact(await body()) };
	} catch (error) {
		if (error instanceof ToolFailure) throw error;
		if (error instanceof NeoError && error.code !== "INTERNAL")
			throw new ToolFailure(error.message.slice(0, 2000));
		throw failureOf(error, redact);
	}
}

const loaded = (note: string | undefined | null) => (note ? ` ${note}` : "");

export const appTools: ToolModule = (registry: ToolRegistry, deps) => {
	const apps = deps.apps as AppService | undefined;
	// Docker is off (no stacks, no image projects): there are no apps.
	if (!apps) return;

	registry.registerTool({
		name: "app_create",
		shows: "job",
		description: `Create a small web app from a template: an image project \`name\` with the template's files, and a dev stack \`<name>-dev\` that runs the dev server with a live preview behind the neod sign-in. Templates: static (Vite + React + TypeScript, nginx in production), fullstack (React frontend, Hono API, SQLite in /data), api (Hono API + SQLite), blank (only package.json and a Dockerfile skeleton: scaffold the rest yourself). Change the files with files_* (scope { imageProject: name }), run commands with container_exec in the dev container (\`<name>-dev-dev-1\`), and put it live with app_release. ${TEMPLATE_RULES}`,
		risk: "control",
		input: z.object({
			name: AppName,
			template: z.enum(TEMPLATE_IDS),
			place: PlaceByName.optional().describe(
				"Where the app's data goes on this server: 'system' for the system disk (also when left out), or a data disk by its name. Only when the owner asks for a disk.",
			),
		}),
		execute: async (input, ctx) => {
			let preview: string | undefined;
			const result = await respond(async () => {
				const { place, ...app } = input;
				const dataPlace = await placeOf(ctx, place, "apps");
				const made = await ctx.caller.apps.create({
					...app,
					...(dataPlace ? { dataPlace } : {}),
				});
				preview = made.preview;
				return [
					`Created the app ${input.name} from the template ${input.template}.`,
					`Preview (dev server with live reload, behind the neod sign-in): ${made.preview}`,
					`Dev container: ${devContainerNameOf(input.name)}; the dev server installs its packages first, so give it a minute. Run commands there with container_exec, which needs no approval in this container.`,
					`Files: files_* with the scope ${scopeOf(input.name)}.`,
					`Rules of the template: ${made.rules}`,
				].join("\n");
			});
			return {
				...result,
				facts: {
					job: {
						state: "done",
						said: [
							"The preview takes a minute to start, behind the neod sign-in.",
						],
						address: preview,
					},
				},
			};
		},
	});

	registry.registerTool({
		name: "app_release",
		shows: "job",
		description: `Put the app \`name\` live: save a snapshot of its files (\`message\`, else "release <n>"), build the image, create or update the prod stack \`<name>\`, deploy it and wait until it is healthy. Answers the address and the build number, or why the build or the health check failed with the end of its log. ${TEMPLATE_RULES}`,
		risk: "control",
		input: z.object({
			name: AppName,
			message: z.string().max(200).optional(),
		}),
		execute: async (input, ctx) => {
			let address: string | undefined;
			let remark: string | undefined;
			const result = await respond(async () => {
				const done = await ctx.caller.apps.release(input);
				address = done.address;
				remark = done.loadedBack ?? undefined;
				return `Released ${input.name}: build #${done.build} is live and healthy at ${done.address} (behind the neod sign-in).${loaded(done.loadedBack)}`;
			});
			// it answers only when the app is live and healthy
			return {
				...result,
				facts: {
					job: {
						state: "done",
						said: ["It is live, behind the neod sign-in."],
						address,
						...(remark && { warnings: [remark] }),
					},
				},
			};
		},
	});

	registry.registerTool({
		name: "app_undo",
		shows: "pairs",
		description:
			"Go back in the history of the app's files. Without `snapshot` it lists the snapshots (newest first) and restores nothing. With `snapshot` (a number from that list) the files are restored to it, after the current files were saved as a snapshot of their own, so an undo can be undone. Snapshots are taken when the app is created, at each app_release and by every undo.",
		risk: SAFE,
		input: z.object({
			name: AppName,
			snapshot: z.number().int().positive().optional(),
		}),
		execute: (input, ctx) =>
			respond(async () => {
				const done = await ctx.caller.apps.undo(input);
				if ("restored" in done)
					return `Restored the files of ${input.name} to "${done.restored}". The files before the undo were saved as a snapshot.${loaded(done.loadedBack)}`;
				return (
					[
						done.snapshots.length === 0
							? `${input.name} has no snapshots.`
							: `Snapshots of ${input.name}, newest first (nothing was restored):`,
						...done.snapshots.map((s) => `${s.id}: ${s.label}`),
					].join("\n") + loaded(done.loadedBack)
				);
			}),
	});

	// a call that names another box is never about an app's dev container: apps are on this server
	const devClass = (input: ExecInput): boolean =>
		!namesOtherBox(input.box) && apps.appOfDevName(input.container) !== null;

	registry.registerTool<ExecInput>({
		name: "container_exec",
		shows: "command",
		description: `Run a command in a running container (docker exec, no terminal). Give \`command\` (a shell line, /bin/sh -c) or \`argv\`. Output is cut at ${EXEC_MAX_BYTES / 1024} KiB per stream; a command that does not finish within timeoutSec (default ${EXEC_DEFAULT_SECONDS}, at most ${EXEC_MAX_SECONDS}) is killed. In the dev container of an app (\`<name>-dev-dev-1\`, working directory /app) it needs no approval, and a stopped dev stack is started first; in any other container the owner is asked, and the host-terminal access level is needed. Use it for npm install, npm test, npm run build and the like. ${TEMPLATE_RULES}`,
		// Both functions of the input see the same fact (the name of an app's dev container); the proof is in `execute`.
		risk: (input) => (devClass(input) ? SAFE : "control"),
		policy: (input) =>
			devClass(input)
				? { app: "docker", kind: "change" }
				: { app: "hostTerminal", kind: "change" },
		input: ExecInput,
		execute: async (input, ctx) => ({
			facts: {
				command: {
					command: input.command ?? (input.argv ?? []).join(" "),
					on: input.container,
				},
			},
			...(await respond(async () => {
				assertNoMark(input.command, ...(input.argv ?? []));
				const timeout = input.timeoutSec ?? EXEC_DEFAULT_SECONDS;
				const argv =
					input.command !== undefined
						? ["/bin/sh", "-c", input.command]
						: (input.argv as string[]);
				const box =
					input.box === undefined
						? undefined
						: ((await boxIdOf(ctx, input.box)) ?? "local");
				const answer = await apps.exec({
					container: input.container,
					...(box ? { box } : {}),
					argv,
					...(input.workdir !== undefined ? { workdir: input.workdir } : {}),
					timeoutSec: timeout,
					judgedAsDev: devClass(input),
					// after the container is found and, for a dev container, proven: the policy of what it really is, and the audit
					beforeRun: (found) => {
						// every container but the app's own proven dev container needs the access level of the host's terminal
						ctx.access(found.app ? "docker" : "hostTerminal", "change");
						ctx.audit(
							`container.exec ${found.container}${found.box ? ` on ${found.box}` : ""}`,
							redact(
								(input.command ?? (input.argv ?? []).join(" ")).slice(
									0,
									COMMAND_AUDIT_CHARS,
								),
							),
						);
					},
				});
				const { result } = answer;
				const lines: string[] = [];
				if (answer.box) lines.push(`Ran on ${answer.box}.`);
				if (answer.loadedBack) lines.push(answer.loadedBack);
				if (answer.warning) lines.push(`Note: ${answer.warning}.`);
				if (answer.started)
					lines.push(
						`The dev stack of ${answer.app} was stopped; it was started.`,
					);
				lines.push(
					result.timedOut
						? `The command did not finish within ${timeout} s and was killed${result.code === null ? " (the exit code is not known; a process it started may still run)" : ""}.`
						: `Exit code: ${result.code}`,
					stream("stdout", result.stdout, result.truncated.stdout),
					stream("stderr", result.stderr, result.truncated.stderr),
				);
				return lines.join("\n");
			})),
		}),
	});
};
