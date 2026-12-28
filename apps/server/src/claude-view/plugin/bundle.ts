import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// What neo ships to a machine: the plugin's files, embedded in the server build as a generated module (bundle.gen.ts), because
// `tsc` copies neither `.sh` nor `.json` into `dist`. The marketplace folder on the machine is written from this bundle by one
// fixed install script (../install.ts); the bytes go over the ssh stdin as `encodeBundle`.

export const MARKETPLACE_NAME = "neo-os";
export const PLUGIN_NAME = "neo";
export const PLUGIN_ID = "neo@neo-os";

/** Files of the plugin directory that neo ships, relative to it. */
export const BUNDLE_SOURCES = [
	".claude-plugin/plugin.json",
	"hooks/hooks.json",
	"hooks/neo-event.sh",
	"hooks/neo-approve.sh",
] as const;

/**
 * The mod (the module of the plugin) has one source, `claude-view/mod/hooks/register.ts`, which also runs under
 * `claude plugin test`; the bundle takes it from there and places it at `neo/hooks/register.ts`.
 */
export const MOD_SOURCE = ["..", "mod", "hooks", "register.ts"] as const;
export const MOD_BUNDLE_PATH = "neo/hooks/register.ts";

/** Modules of packages/shared the mod needs, kept as copies in `mod/hooks/memory/` (bundle.test.ts holds them equal). */
export const SHARED_COPIES = [
	"memory-claude-mem-map.ts",
	"memory-code.ts",
	"memory-diff.ts",
	"memory-fence.ts",
	"memory-gives.ts",
	"memory-note-clean.ts",
	"memory-outputs.ts",
	"memory-quote.ts",
	"memory-reach.ts",
	"memory-rows.ts",
	"memory-secrets.ts",
	"memory-shell.ts",
	"memory-told.ts",
	"memory-tools.ts",
	"memory-values.ts",
] as const;
/** The memory part of the mod, beside `register.ts` as in the source. */
const MEMORY_FILES = [
	"activity.ts",
	"agent-files.ts",
	"ask.ts",
	"claude-mem.ts",
	"counts.ts",
	"file-hint.ts",
	"folders.ts",
	"gate.ts",
	"memory.ts",
	"note-status.ts",
	"note-store.ts",
	"notes.ts",
	...SHARED_COPIES,
	"question.ts",
	"rows.ts",
	"scan.ts",
	"send.ts",
	"state.ts",
	"summary.ts",
	"tool.ts",
	"tools.ts",
];

export interface BundleFile {
	/** Relative to the marketplace root. */
	path: string;
	mode: 0o644 | 0o755;
	content: string;
}

export interface Bundle {
	version: string;
	files: BundleFile[];
	sha256: string;
}

export function marketplaceJson(version: string): string {
	return JSON.stringify({
		name: MARKETPLACE_NAME,
		owner: { name: "neod" },
		plugins: [
			{
				name: PLUGIN_NAME,
				source: "./neo",
				description:
					"Tells neod when this session waits for you, works or ends, lets neod send the prompts and allowed commands you type in neod's chat view, and lets you answer its permission dialogs, questions and plans from neod after you switch that on for a session. With neod's memory set up, it sends a project's conversations to your neod only for a project you answered Yes, and in approved projects Claude can search and keep notes there. Before an answer only the folder's name, a random id of the folder and one of this installation go there. Where you tick projects with the neod command, neod also gets their names, places and counts, to show you what you confirm there; no conversation and no note goes before that. A No or Only facts you answered is remembered and said to neod again, by the folder's random id, so that it holds after neod was restored or this computer was connected anew.",
				version,
			},
		],
	});
}

/** sha256 hex over path, NUL, mode (octal), NUL, content, NUL of the files sorted by path. */
export function bundleSha(files: readonly BundleFile[]): string {
	const hash = createHash("sha256");
	for (const file of [...files].sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	))
		hash.update(`${file.path}\0${file.mode.toString(8)}\0${file.content}\0`);
	return hash.digest("hex");
}

/** Tests and the generator only: reads the source files of the plugin directory. */
export function readBundle(pluginDir: string): Bundle {
	const read = (name: string) => readFileSync(join(pluginDir, name), "utf8");
	const version = (
		JSON.parse(read(".claude-plugin/plugin.json")) as {
			version: string;
		}
	).version;
	const files: BundleFile[] = [
		{
			path: ".claude-plugin/marketplace.json",
			mode: 0o644,
			content: marketplaceJson(version),
		},
		...BUNDLE_SOURCES.map(
			(source): BundleFile => ({
				path: `neo/${source}`,
				mode: source.endsWith(".sh") ? 0o755 : 0o644,
				content: read(source),
			}),
		),
		{
			path: MOD_BUNDLE_PATH,
			mode: 0o644,
			content: read(join(...MOD_SOURCE)),
		},
		...MEMORY_FILES.map(
			(name): BundleFile => ({
				path: `neo/hooks/memory/${name}`,
				mode: 0o644,
				content: read(join(...MOD_SOURCE.slice(0, -1), "memory", name)),
			}),
		),
	];
	return { version, files, sha256: bundleSha(files) };
}

/** The exact text of `bundle.gen.ts`. */
export function renderBundleModule(bundle: Bundle): string {
	const files = bundle.files
		.map(
			(file) =>
				`\t\t{\n\t\t\tpath: ${JSON.stringify(file.path)},\n\t\t\tmode: 0o${file.mode.toString(8)},\n\t\t\tcontent: ${JSON.stringify(file.content)},\n\t\t},\n`,
		)
		.join("");
	return `// Generated by \`NEO_UPDATE_BUNDLE=1 pnpm exec vitest run apps/server/src/claude-view/plugin/bundle.test.ts\`. Do not edit.
import type { Bundle } from "./bundle.js";

export const BUNDLE: Bundle = {
\tversion: ${JSON.stringify(bundle.version)},
\tsha256: ${JSON.stringify(bundle.sha256)},
\tfiles: [
${files}\t],
};
`;
}

/** INSTALL_SCRIPT's stdin: one line per file `f <644|755> <path> <base64 of content>`, then `end`. */
export function encodeBundle(bundle: Bundle): string {
	const lines = bundle.files.map(
		(file) =>
			`f ${file.mode.toString(8)} ${file.path} ${Buffer.from(file.content, "utf8").toString("base64")}`,
	);
	return `${[...lines, "end"].join("\n")}\n`;
}
