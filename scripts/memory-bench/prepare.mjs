// The `prepare` stage, the only one with network: fetches the pinned sources (and pinned model files) and cuts the corpus into
// the pieces every later stage works on. The same sources give the same pieces.jsonl, byte for byte: a fixed order of
// projects and files, no random numbers. Where only some of a project's pieces are wanted, or a time is needed, a hash of the
// document's name decides.
import { createHash } from "node:crypto";
import {
	closeSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { chunkText } from "./lib/chunk.mjs";
import { checkoutPinned, fetchPinned, sha256Of } from "./lib/fetch.mjs";
import { runStage } from "./lib/stage.mjs";

const MAX_FILE_BYTES = 1_000_000;
const PROSE = new Set([".md", ".mdx", ".rst", ".txt"]);
const CODE = new Set(
	[
		".ts .tsx .mts .cts .js .mjs .cjs .jsx .c .h .cc .cpp .S .sh .bash .py .pl .rs .go .awk",
		".sql .css .html .yml .yaml .toml .service .timer .socket .target .mount .automount .rules .exp",
	]
		.join(" ")
		.split(" "),
);
const CODE_NAMES = new Set(["Dockerfile", "Makefile", "Kconfig", "Kbuild"]);
const LOCK_FILES =
	/(^|\/)(pnpm-lock\.yaml|package-lock\.json|[^/]*\.lock|[^/]*-lock\.ya?ml)$/;
const GENERATED = /(\.gen\.[cm]?tsx?|[.-]min\.(js|mjs|cjs|css))$/;
/** Code with lines this long on average was written by a program, not by a person. */
const MINIFIED_LINE = 500;

const hashOf = (text) => createHash("sha256").update(text).digest("hex");
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The text of a file, or null for a binary one. */
const readText = (path) => {
	const bytes = readFileSync(path);
	if (bytes.includes(0)) return null;
	try {
		return utf8.decode(bytes);
	} catch {
		return null;
	}
};

const isMinified = (text) =>
	text.length / text.split("\n").length > MINIFIED_LINE;

/**
 * JSON leaves U+2028 and U+2029 as they are, and line readers (Node's readline) break a line there. Escaped, they mean the
 * same and a piece stays on one line.
 */
const toLine = (piece) =>
	JSON.stringify(piece)
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");

/** The files under `folder` as paths relative to `root`; links and `.git` are left out. */
const filesUnder = (root, folder, exclude, found = []) => {
	for (const entry of readdirSync(join(root, folder), {
		withFileTypes: true,
	})) {
		const path = folder ? `${folder}/${entry.name}` : entry.name;
		if (entry.name === ".git" || exclude.includes(path)) continue;
		if (entry.isDirectory()) filesUnder(root, path, exclude, found);
		else if (entry.isFile()) found.push(path);
	}
	return found;
};

/** The documents of a project that lives in a checked-out repository, in the order of their paths. */
function* repositoryDocuments(root, project, source) {
	const exclude = source.exclude ?? [];
	const paths = (project.paths ?? [""])
		.flatMap((folder) => filesUnder(root, folder, exclude))
		.sort();
	for (const path of paths) {
		if (LOCK_FILES.test(path) || GENERATED.test(path)) continue;
		const extension = extname(path);
		const name = path.slice(path.lastIndexOf("/") + 1);
		const prose = PROSE.has(extension);
		const script = extension === "";
		if (!prose && !CODE.has(extension) && !CODE_NAMES.has(name) && !script)
			continue;
		const file = join(root, path);
		if (statSync(file).size > MAX_FILE_BYTES) continue;
		const text = readText(file);
		if (text === null) continue;
		// A file without an extension counts only when it is a script.
		if (script && !CODE_NAMES.has(name) && !text.startsWith("#!")) continue;
		if (!prose && isMinified(text)) continue;
		yield {
			path,
			kind: prose ? (project.lang ?? source.lang ?? "en") : "code",
			text,
		};
	}
}

/** The articles of a Wikipedia dump in Parquet, in the order of the file. */
async function* parquetDocuments(file, source) {
	// Only needed here; the tests of the rest run without this folder's packages.
	const { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } =
		await import("hyparquet");
	const buffer = await asyncBufferFromFile(file);
	const metadata = await parquetMetadataAsync(buffer);
	let rowStart = 0;
	for (const group of metadata.row_groups) {
		const rowEnd = rowStart + Number(group.num_rows);
		const rows = await parquetReadObjects({
			file: buffer,
			metadata,
			columns: ["title", "text"],
			rowStart,
			rowEnd,
		});
		for (const { title, text } of rows)
			yield { path: title, kind: source.lang, text };
		rowStart = rowEnd;
	}
}

const fileName = (source) => source.url.slice(source.url.lastIndexOf("/") + 1);

const documentsOf = (config, project, root) => {
	const source =
		config.sources?.find((one) => one.name === project.source) ?? {};
	const folder = join(root, project.source);
	return source.type === "parquet"
		? parquetDocuments(join(folder, fileName(source)), source)
		: repositoryDocuments(folder, project, source);
};

/**
 * How many pieces each project gives: all of them, a given number, or, for the projects that say neither, a share of what
 * is left of the total in proportion to what they hold.
 */
const sharesOf = (total, projects) => {
	const shares = new Map();
	const fill = [];
	let left = total;
	for (const project of projects) {
		if (project.count === undefined && !project.all) {
			fill.push(project);
			continue;
		}
		if (project.count > project.available)
			throw new Error(
				`corpus too small: ${project.name} has ${project.available} of ${project.count} pieces`,
			);
		shares.set(project.name, project.count ?? project.available);
		left -= project.count ?? project.available;
	}
	const held = fill.reduce((sum, project) => sum + project.available, 0);
	if (left > held)
		throw new Error(
			`corpus too small: ${left - held} of ${total} pieces are missing`,
		);
	if (left < 0)
		throw new Error(
			`the fixed projects already hold ${-left} pieces more than ${total}`,
		);
	let given = 0;
	for (const project of fill) {
		const share =
			held === 0 ? 0 : Math.floor((left * project.available) / held);
		shares.set(project.name, share);
		given += share;
	}
	// What the rounding down left over, one piece each.
	for (const project of fill) {
		if (given === left) break;
		if (shares.get(project.name) >= project.available) continue;
		shares.set(project.name, shares.get(project.name) + 1);
		given++;
	}
	return shares;
};

/** Marks which pieces are written: whole documents, in the order of the hash of their names, until the share is full. */
const choose = (project, share) => {
	let left = share;
	const order = project.documents
		.map((document) => ({
			document,
			key: hashOf(`${project.name}/${document.path}`),
		}))
		.sort((a, b) => (a.key < b.key ? -1 : 1));
	for (const { document } of order) {
		document.chosen = document.unique.slice(0, left);
		left -= document.chosen.length;
	}
};

export async function buildPieces(config, root, out) {
	const from = Date.parse(config.time.from);
	const span = Date.parse(config.time.to) - from;
	const seen = new Set();
	let duplicates = 0;

	// First pass: which pieces of which document there are. The texts are not kept.
	const projects = [];
	for (const project of config.projects) {
		const documents = [];
		let available = 0;
		for await (const document of documentsOf(config, project, root)) {
			const unique = [];
			chunkText(document.text).forEach((text, index) => {
				if (text.trim() === "") return;
				const key = hashOf(text).slice(0, 24);
				if (seen.has(key)) duplicates++;
				else {
					seen.add(key);
					unique.push(index);
				}
			});
			documents.push({ path: document.path, unique });
			available += unique.length;
		}
		projects.push({ ...project, documents, available });
		console.log(`${project.name}: ${available} pieces to choose from`);
	}
	seen.clear();
	const shares = sharesOf(config.total, projects);
	for (const project of projects) choose(project, shares.get(project.name));

	// Second pass: the same documents in the same order, and the chosen pieces are written.
	const stats = { pieces: 0, duplicates, byKind: {}, byProject: {} };
	const temporary = `${out}.tmp`;
	const file = openSync(temporary, "w");
	try {
		let buffered = "";
		const flush = () => {
			const bytes = Buffer.from(buffered);
			for (let at = 0; at < bytes.length; ) at += writeSync(file, bytes, at);
			buffered = "";
		};
		for (const project of projects) {
			const counted = { pieces: 0, available: project.available, documents: 0 };
			stats.byProject[project.name] = counted;
			let next = 0;
			for await (const document of documentsOf(config, project, root)) {
				const { chosen } = project.documents[next++];
				if (chosen.length === 0) continue;
				counted.documents++;
				const texts = chunkText(document.text);
				const hash = hashOf(`${project.name}/${document.path}`);
				// Somewhere in the span, by the name of the document; its pieces follow each other by a second.
				const first = from + (Number.parseInt(hash.slice(0, 12), 16) % span);
				for (const index of chosen) {
					const piece = {
						id: stats.pieces++,
						project: project.name,
						kind: document.kind,
						path: document.path,
						time: Math.min(first + index * 1000, from + span - 1),
						text: texts[index],
					};
					buffered += `${toLine(piece)}\n`;
					counted.pieces++;
					stats.byKind[piece.kind] = (stats.byKind[piece.kind] ?? 0) + 1;
					if (buffered.length > 1 << 22) flush();
				}
			}
		}
		flush();
	} finally {
		closeSync(file);
	}
	for (const [kind, least] of Object.entries(config.min ?? {}))
		if ((stats.byKind[kind] ?? 0) < least) {
			rmSync(temporary);
			throw new Error(
				`corpus too small: ${stats.byKind[kind] ?? 0} of at least ${least} pieces of kind ${kind}`,
			);
		}
	stats.bytes = statSync(temporary).size;
	stats.sha256 = await sha256Of(temporary);
	renameSync(temporary, out);
	return stats;
}

const fetchSources = async (sources, root) => {
	for (const source of sources) {
		console.log(`fetching ${source.name}`);
		const folder = join(root, source.name);
		if (source.type === "parquet")
			await fetchPinned(
				source.url,
				source.sha256,
				join(folder, fileName(source)),
			);
		else checkoutPinned(source.repo, source.commit, folder, source.sparse);
	}
};

async function main() {
	const data = process.env.MEMORY_BENCH_DIR;
	if (!data)
		throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");
	const here = (name) => new URL(name, import.meta.url);
	const config = JSON.parse(readFileSync(here("sources.json"), "utf8"));

	// Model files for later stages. Outside the stage: a file added later is fetched without cutting the corpus again.
	for (const file of config.files)
		await fetchPinned(file.url, file.sha256, join(data, file.dest));

	// The stored result stands only for these sources, this code, and a pieces.jsonl that is still there.
	const fingerprint = hashOf(
		JSON.stringify([
			config.total,
			config.min,
			config.time,
			config.sources,
			config.projects,
		]) +
			["prepare.mjs", "lib/chunk.mjs"]
				.map((name) => readFileSync(here(name), "utf8"))
				.join(""),
	);
	const out = join(data, "pieces.jsonl");
	const resultFile = join(data, "results", "prepare.json");
	try {
		const stored = JSON.parse(readFileSync(resultFile, "utf8"));
		if (
			stored.fingerprint !== fingerprint ||
			statSync(out).size !== stored.bytes
		)
			rmSync(resultFile);
	} catch {
		rmSync(resultFile, { force: true });
	}

	const result = await runStage("prepare", data, async () => {
		const started = Date.now();
		const root = join(data, "sources");
		await fetchSources(config.sources, root);
		const fetched = Date.now();
		const stats = await buildPieces(config, root, out);
		return {
			...stats,
			fingerprint,
			secondsFetching: Math.round((fetched - started) / 1000),
			secondsCutting: Math.round((Date.now() - fetched) / 1000),
		};
	});
	if (result.failed) throw new Error(result.failed);
	console.log(
		`\n${result.pieces} pieces, ${result.duplicates} repeated ones left out, ${result.bytes} bytes`,
	);
	console.table(result.byKind);
	console.table(result.byProject);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
	await main().catch((error) => {
		console.error(`prepare: ${error.message}`);
		process.exit(1);
	});
}
