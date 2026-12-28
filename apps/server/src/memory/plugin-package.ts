import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import {
	type Bundle,
	type BundleFile,
	MARKETPLACE_NAME,
	PLUGIN_NAME,
} from "../claude-view/plugin/bundle.js";

// The plugin as a computer of the owner gets it from neod: a zip and the marketplace file that names it with its checksum.
// It is made from the bundle neod ships to its machines, without the parts that need neod on the same machine: the shell
// hooks (events, approvals) are left out, so nothing of them runs or writes there. The same bundle gives the same bytes.

export const PLUGIN_BASE = "/memory/plugin";
export const MARKETPLACE_PATH = `${PLUGIN_BASE}/marketplace.json`;
export const zipPath = (version: string) =>
	`${PLUGIN_BASE}/${PLUGIN_NAME}-${version}.zip`;

const DESCRIPTION =
	"neod's memory on this computer. It asks once per project whether your neod keeps its conversations, and sends them there only for a project you answered Yes: the folder and repository address, your messages, Claude's answers, commands with their output and file changes, after removing the secrets it recognises. In such a project, and in one answered Only facts, a session gets neod's notes at its start, and Claude can search and keep notes there (also /neo-remember). Before an answer only the folder's name, a random id of the folder and one of this installation go there. Where you tick projects with the neod command, neod also gets their names, places and counts, to show you what you confirm there; no conversation and no note goes before that. A No or Only facts you answered is remembered and said to neod again, by the folder's random id, so that it holds after neod was restored or this computer was connected anew.";

/** The files of the zip, the plugin at its top, sorted by path. */
export function laptopFiles(bundle: Bundle): BundleFile[] {
	const prefix = `${PLUGIN_NAME}/`;
	return bundle.files
		.filter(
			(file) => file.path.startsWith(prefix) && !file.path.endsWith(".sh"),
		)
		.map((file) => {
			const path = file.path.slice(prefix.length);
			return { ...file, path, content: adapted(path, file.content) };
		})
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function adapted(path: string, content: string): string {
	if (path === "hooks/hooks.json") {
		const { modules } = JSON.parse(content) as { modules: string[] };
		return `${JSON.stringify({ modules }, null, "\t")}\n`;
	}
	if (path === ".claude-plugin/plugin.json") {
		const manifest = JSON.parse(content) as Record<string, unknown>;
		return `${JSON.stringify({ ...manifest, description: DESCRIPTION }, null, "\t")}\n`;
	}
	return content;
}

/**
 * A zip with every file stored as it is (no compression, so the bytes do not depend on a zlib version), one fixed date and
 * the file's Unix mode.
 */
export function zipOf(files: readonly BundleFile[]): Buffer {
	const body: Buffer[] = [];
	const directory: Buffer[] = [];
	let offset = 0;
	for (const file of files) {
		const name = Buffer.from(file.path, "utf8");
		const data = Buffer.from(file.content, "utf8");
		const sum = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		// no flags, method 0 (stored), time 0 and the first date a zip can say (1 January 1980)
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		// made by Unix, so the mode below is read
		entry.writeUInt16LE((3 << 8) | 20, 4);
		entry.writeUInt16LE(20, 6);
		local.copy(entry, 8, 6, 28);
		entry.writeUInt16LE(name.length, 28);
		entry.writeUInt32LE(((0o100000 | file.mode) << 16) >>> 0, 38);
		entry.writeUInt32LE(offset, 42);
		body.push(local, name, data);
		directory.push(entry, name);
		offset += local.length + name.length + data.length;
	}
	const size = directory.reduce((sum, part) => sum + part.length, 0);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(size, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...body, ...directory, end]);
}

export interface PluginPackage {
	version: string;
	zip: Buffer;
	sha256: string;
	/** The marketplace file as served from `origin`. */
	marketplace(origin: string): string;
}

export function createPluginPackage(bundle: Bundle = BUNDLE): PluginPackage {
	const zip = zipOf(laptopFiles(bundle));
	const sha256 = createHash("sha256").update(zip).digest("hex");
	const { version } = bundle;
	return {
		version,
		zip,
		sha256,
		marketplace: (origin) =>
			JSON.stringify({
				name: MARKETPLACE_NAME,
				owner: { name: "neod" },
				plugins: [
					{
						name: PLUGIN_NAME,
						version,
						description: DESCRIPTION,
						source: {
							source: "archive",
							url: `${origin}${zipPath(version)}`,
							sha256,
						},
					},
				],
			}),
	};
}
