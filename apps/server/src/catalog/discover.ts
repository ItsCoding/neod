// The third-party CasaOS stores that Awesome-CasaOS lists, measured so that the owner can pick which to add by hand.
// A developer report only: each candidate is checked out as data, judged the way the conversion report judges, and
// written as a table. It never edits CATALOG_REPOSITORIES and enables nothing.
//
//   node apps/server/dist/catalog/discover.js <out.md>

import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	clean,
	convertAny,
	isDuplicate,
	knownBases,
	parseStoreList,
	type StoreCandidate,
} from "@neo/catalog";
import {
	CATALOG_REPOSITORIES,
	type CatalogApp,
	splitRiskKey,
} from "@neo/shared";
import { spawnGit } from "../git/git.js";
import { type RiskFlag, riskKey } from "../stacks/risk.js";
import {
	type Checkout,
	defaultBranch,
	fetchSource,
	readCheckoutFile,
	readFormat,
	sources,
	sparseCheckout,
} from "./fetch.js";
import { dockerCompose, judgeApp, type ReportCompose } from "./report.js";

export type DiscoveryRow = StoreCandidate & {
	apps: number;
	converted: number;
	noFlags: number;
	confirm: number;
	refused: number;
	/** Compose rejected the rendered app, so the analyzer did not judge it. */
	composeError: number;
	manual: number;
	duplicates: number;
	/** Per app, once each: a risk code, or `unreviewed_option: <key>`. */
	unusual: Record<string, number>;
};

const AWESOME = "https://github.com/IceWhaleTech/Awesome-CasaOS";
const LIST = "content/3rd-party-app-stores/list.md";
const TIMEOUT_MS = 10 * 60_000;
const CATALOG_URLS = new Set(
	Object.values(CATALOG_REPOSITORIES).map((r) => r.url.toLowerCase()),
);

const cell = (text: string, max = 200): string =>
	clean(text, max).replaceAll("|", "\\|").trim() || "-";

function countUnusual(into: Record<string, number>, risks: RiskFlag[]) {
	const keys = new Set(
		risks.map((f) =>
			f.code === "unreviewed_option"
				? `unreviewed_option: ${splitRiskKey(riskKey(f)).value}`
				: f.code,
		),
	);
	for (const key of keys) into[key] = (into[key] ?? 0) + 1;
}

async function measure(
	candidate: StoreCandidate,
	o: {
		checkout: (
			repo: string,
			ref: StoreCandidate["ref"],
		) => Promise<string | null>;
		known: Set<string>;
		compose: ReportCompose;
		work: string;
	},
): Promise<DiscoveryRow> {
	const row: DiscoveryRow = {
		...candidate,
		apps: 0,
		converted: 0,
		noFlags: 0,
		confirm: 0,
		refused: 0,
		composeError: 0,
		manual: 0,
		duplicates: 0,
		unusual: {},
	};
	// A candidate with a problem, or one that is a neo catalog already, is listed and never checked out.
	if (candidate.problem !== null || candidate.repo === null) return row;
	if (CATALOG_URLS.has(candidate.repo))
		return { ...row, problem: "already a neod catalog source" };
	let root: string | null = null;
	try {
		root = await o.checkout(candidate.repo, candidate.ref);
	} catch {
		root = null;
	}
	if (!root) return { ...row, problem: "could not be checked out" };
	let templates: Checkout["templates"];
	try {
		templates = await readFormat(root, "casaos", "Apps");
	} catch {
		return { ...row, problem: "could not be read" };
	}
	for (const template of templates) {
		row.apps++;
		const app = convertAny("casaos", template, undefined, "casaos");
		if ("skip" in app) continue;
		row.converted++;
		if (isDuplicate(app, o.known)) row.duplicates++;
		if (app.level === "manual") {
			row.manual++;
			continue;
		}
		const judged = await judgeApp(app, o.compose, o.work);
		if (judged.outcome === "composeError") {
			row.composeError++;
			continue;
		}
		countUnusual(row.unusual, judged.risks);
		if (judged.outcome === "refused") row.refused++;
		else if (judged.outcome === "confirm") row.confirm++;
		else row.noFlags++;
	}
	return row;
}

/**
 * One row per candidate of the list, in the list's order. A candidate with a problem, or one whose checkout fails, has
 * its problem and zero counts. Apps are judged as the conversion report judges them.
 */
export async function discoverStores(o: {
	list: string;
	checkout: (
		repo: string,
		ref: StoreCandidate["ref"],
	) => Promise<string | null>;
	known: CatalogApp[];
	compose?: ReportCompose;
}): Promise<DiscoveryRow[]> {
	const work = realpathSync(mkdtempSync(join(tmpdir(), "neo-discover-")));
	try {
		const known = knownBases(o.known);
		const compose = o.compose ?? dockerCompose;
		const rows: DiscoveryRow[] = [];
		for (const candidate of parseStoreList(o.list))
			rows.push(
				await measure(candidate, {
					checkout: o.checkout,
					known,
					compose,
					work,
				}),
			);
		return rows;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

export function formatTable(rows: DiscoveryRow[]): string {
	const top = (unusual: Record<string, number>) =>
		Object.entries(unusual)
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.slice(0, 3)
			.map(([key, n]) => `${cell(key, 80)} (${n})`)
			.join(", ") || "-";
	const ref = (r: DiscoveryRow) =>
		r.ref
			? `${r.ref.kind} ${cell(r.ref.name)}`
			: r.repo
				? "default branch"
				: "-";
	const line = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
	return (
		[
			line([
				"Store",
				"Repository",
				"Ref",
				"Apps",
				"Converted",
				"No flags",
				"Confirm",
				"Refused",
				"Compose error",
				"Manual",
				"Duplicates",
				"Top three unusual",
				"Problem",
			]),
			line([
				"---",
				"---",
				"---",
				"---:",
				"---:",
				"---:",
				"---:",
				"---:",
				"---:",
				"---:",
				"---:",
				"---",
				"---",
			]),
			...rows.map((r) =>
				line([
					cell(r.name, 120),
					r.repo ? cell(r.repo) : "-",
					ref(r),
					r.apps,
					r.converted,
					r.noFlags,
					r.confirm,
					r.refused,
					r.composeError,
					r.manual,
					r.duplicates,
					top(r.unusual),
					r.problem ? cell(r.problem) : "-",
				]),
			),
		].join("\n") + "\n"
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const out = process.argv[2];
	if (!out) {
		console.error("usage: node apps/server/dist/catalog/discover.js <out.md>");
		process.exit(2);
	}
	const work = realpathSync(mkdtempSync(join(tmpdir(), "neo-discover-cli-")));
	let counter = 0;
	try {
		const listRoot = join(work, "list");
		const listHooks = join(work, "list-hooks");
		mkdirSync(listHooks, { mode: 0o700 });
		await sparseCheckout({
			url: AWESOME,
			branch: "main",
			patterns: ["/" + LIST],
			root: listRoot,
			hooks: listHooks,
			exec: spawnGit,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const bytes = await readCheckoutFile(listRoot, LIST);
		if (!bytes) throw new Error("the store list is missing or too large");

		const known: CatalogApp[] = [];
		for (const source of ["casaos", "linuxserver"] as const) {
			const checkout = await fetchSource(source, {
				dir: join(work, source),
				exec: spawnGit,
				mock: false,
			});
			for (const t of checkout.templates) {
				const app = convertAny("casaos", t, undefined, source);
				if (!("skip" in app)) known.push(app);
			}
		}

		const rows = await discoverStores({
			list: bytes.toString("utf8"),
			known,
			checkout: async (repo, ref) => {
				const n = ++counter;
				const root = join(work, `candidate-${n}`);
				const hooks = join(work, `candidate-${n}-hooks`);
				try {
					mkdirSync(hooks, { mode: 0o700 });
					const branch =
						ref?.name ??
						(await defaultBranch(
							repo,
							spawnGit,
							AbortSignal.timeout(TIMEOUT_MS),
						));
					await sparseCheckout({
						url: repo,
						branch,
						patterns: sources.casaos.patterns,
						root,
						hooks,
						exec: spawnGit,
						signal: AbortSignal.timeout(TIMEOUT_MS),
					});
					return root;
				} catch (error) {
					console.error(
						`${repo}: ${error instanceof Error ? error.message : "failed"}`,
					);
					await rm(root, { recursive: true, force: true });
					return null;
				} finally {
					await rm(hooks, { recursive: true, force: true });
				}
			},
		});
		writeFileSync(out, formatTable(rows));
		console.log(`${rows.length} candidates written to ${out}`);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
