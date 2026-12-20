// The conversion report: every template of a checkout converted, rendered with dummy values, read by `docker compose
// config` and judged by the same analysis as any stack. A drop of "no flags" between two runs is a regression.
//
//   node apps/server/dist/catalog/report.js <checkout> [coolify|runtipi|casaos|umbrel|linuxserver|geiserx|dokploy|caprover|haxxnet]
//
// The templates are untrusted. Nothing of them is run: `compose config` only reads, and a template that would make
// Compose read other files (`include`, `extends`, `env_file`, a relative path) is manual and never handed to it.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appCategoryOf, convertAny, renderApp } from "@neo/catalog";
import { type ComposeModel, type ComposeProject, composeArgv } from "@neo/host";
import { type CatalogApp, catalogRepository, type RiskCode } from "@neo/shared";
import { redact } from "../jobs/redact.js";
import { analyzeCompose } from "../stacks/analyze.js";
import { writeEnvFile } from "../stacks/envfile.js";
import { acknowledgeable, type RiskFlag } from "../stacks/risk.js";
import { type ActiveSource, activeSources, readSource } from "./fetch.js";

export type ReportCompose = (
	project: ComposeProject,
) => Promise<{ model: ComposeModel; warnings: string[] }>;

const OUTCOMES = [
	"noFlags",
	"confirm",
	"refused",
	"composeError",
	"manual",
	"skipped",
] as const;
type Outcome = (typeof OUTCOMES)[number];

export interface Report {
	templates: number;
	categories: Record<string, number>;
	yamlOnly: number;
	publishedOnly: string[];
	converted: number;
	noFlags: number;
	needsConfirmation: number;
	refused: number;
	composeError: number;
	manual: number;
	skipped: number;
	/** The ten most frequent reasons of everything that is not "no flags". */
	reasons: [string, number][];
	/** The apps of each outcome by name, so that two runs can be compared. */
	apps: Record<Outcome, string[]>;
}

/** `docker compose config` with nothing of the shell's environment but what docker needs to start. */
export const dockerCompose: ReportCompose = (project) =>
	new Promise((resolve, reject) => {
		const [command = "docker", ...args] = composeArgv(project, "config", [
			"--format",
			"json",
		]);
		execFile(
			command,
			args,
			{
				env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
				timeout: 60_000,
				maxBuffer: 8 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error) return reject(new Error("Compose rejected the template"));
				resolve({
					model: JSON.parse(stdout) as ComposeModel,
					warnings: stderr
						.split("\n")
						.map((l) => /msg="((?:[^"\\]|\\.)*)"/.exec(l)?.[1])
						.filter((m) => m !== undefined)
						.map((m) => m.replaceAll('\\"', '"')),
				});
			},
		);
	});

/** A value for every setting without a default: a number, so that it also serves as a port. */
const dummyValues = (app: CatalogApp): Record<string, string> =>
	Object.fromEntries(
		app.fields
			.filter(
				(f) =>
					f.type !== "generated" &&
					(catalogRepository(app.source).format !== "coolify" ||
						f.default === null),
			)
			.map((f) => [
				f.key,
				f.default ??
					f.options?.[0]?.value ??
					(f.format === "number" ? String(f.min ?? f.max ?? 1) : undefined) ??
					(f.format === "boolean"
						? "true"
						: f.format === "email"
							? "test@example.invalid"
							: "10000"),
			]),
	);

/** The reason without what differs from app to app, so that equal causes add up. */
const general = (reason: string): string =>
	redact(reason.slice(0, 512))
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/^\S+ (needs|uses) /, "a service $1 ")

		.replace(/(SERVICE_[A-Z0-9]+)_[A-Za-z0-9_]+/g, "$1_*")
		.slice(0, 160);

/** What Compose and the stack analyzer say about one converted app. `risks` are the analyzer's flags. */
export type Judgement =
	| { outcome: "noFlags"; risks: RiskFlag[] }
	| { outcome: "confirm"; flags: RiskCode[]; risks: RiskFlag[] }
	| { outcome: "refused"; code: string; risks: RiskFlag[] }
	| { outcome: "composeError"; message: string };

/**
 * Renders a converted app with dummy values into `work`, reads it with `compose` and judges it with the analyzer of
 * stacks, the same way for the report and for the store discovery. Nothing is started.
 */
export async function judgeApp(
	app: CatalogApp,
	compose: ReportCompose,
	work: string,
): Promise<Judgement> {
	const name = app.appId.slice(0, 60);
	const directory = mkdtempSync(join(work, name + "-"));
	try {
		const primaryHost = app.web
			? `${app.web.service}:${app.web.port}`
			: (app.services[0]?.name ?? name);
		const rendered = renderApp(
			app,
			{
				values: dummyValues(app),
				folders: [],
				address: { primaryUrl: `http://${primaryHost}`, primaryHost },
			},
			(n) => randomBytes(n),
		);
		const file = join(directory, "compose.yaml");
		writeFileSync(file, rendered.compose, { mode: 0o600 });
		const envFile = join(directory, "neo.env");
		writeEnvFile(envFile, rendered.env);
		const config = await compose({
			name,
			directory,
			files: [file],
			envFiles: [envFile],
		});
		const check = analyzeCompose(config.model, {
			projectDir: directory,
			nasMounts: [],
			warnings: config.warnings,
			composeFile: { path: file, base: directory },
		});
		const flags = acknowledgeable(check.risks);
		if (!check.ok) {
			const error = check.issues.find((i) => i.severity === "error");
			return {
				outcome: "refused",
				code: error?.code ?? "unknown",
				risks: check.flags,
			};
		}
		if (flags.length > 0)
			return { outcome: "confirm", flags, risks: check.flags };
		return { outcome: "noFlags", risks: check.flags };
	} catch (error) {
		return {
			outcome: "composeError",
			message:
				error instanceof Error
					? error.message.replaceAll(directory, ".")
					: "failed",
		};
	}
}

export async function runReport(o: {
	dir: string;
	source?: ActiveSource;
	compose?: ReportCompose;
}): Promise<Report> {
	const compose = o.compose ?? dockerCompose;
	const report: Report = {
		templates: 0,
		categories: {},
		yamlOnly: 0,
		publishedOnly: [],
		converted: 0,
		noFlags: 0,
		needsConfirmation: 0,
		refused: 0,
		composeError: 0,
		manual: 0,
		skipped: 0,
		reasons: [],
		apps: Object.fromEntries(OUTCOMES.map((o) => [o, []])) as unknown as Record<
			Outcome,
			string[]
		>,
	};
	const reasons = new Map<string, number>();
	const count = (reason: string) =>
		reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
	// Compose resolves paths through links (`/var` on macOS): the real folder keeps the project its own.
	const work = realpathSync(mkdtempSync(join(tmpdir(), "neo-catalog-report-")));
	try {
		const source = o.source ?? "coolify";
		const format = catalogRepository(source).format;
		for (const template of await readSource(o.dir, source)) {
			if (source === "runtipi" && template.input?.yamlOnly) {
				report.yamlOnly++;
				continue;
			}
			report.templates++;
			const app = convertAny(format, template, undefined, source);
			if ("skip" in app) {
				report.skipped++;
				report.apps.skipped.push(`${template.file}: ${app.skip}`);
				count(`skipped: ${general(app.skip)}`);
				continue;
			}
			report.converted++;
			const category = appCategoryOf(app);
			report.categories[category] = (report.categories[category] ?? 0) + 1;
			if (app.level === "manual") {
				report.manual++;
				report.apps.manual.push(`${app.appId}: ${app.manualReason}`);
				count(`manual: ${general(app.manualReason ?? "")}`);
				continue;
			}
			const judged = await judgeApp(app, compose, work);
			switch (judged.outcome) {
				case "refused":
					report.refused++;
					count(`refused: ${judged.code}`);
					report.apps.refused.push(`${app.appId}: ${judged.code}`);
					break;
				case "confirm":
					report.needsConfirmation++;
					report.apps.confirm.push(`${app.appId}: ${judged.flags.join(", ")}`);
					for (const code of judged.flags) count(`flag: ${code}`);
					break;
				case "composeError":
					report.composeError++;
					report.apps.composeError.push(app.appId);
					count(`compose error: ${general(judged.message)}`);
					break;
				case "noFlags":
					if (judged.risks.some((f) => f.code === "published_ports"))
						report.publishedOnly.push(app.appId);
					report.noFlags++;
					report.apps.noFlags.push(app.appId);
					break;
			}
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	report.reasons = [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 10);
	return report;
}

export const formatReport = (r: Report): string =>
	[
		`templates: ${r.templates}`,
		`converted: ${r.converted}`,
		`no flags: ${r.noFlags}`,
		`needs confirmation: ${r.needsConfirmation}`,
		`refused: ${r.refused}`,
		`compose error: ${r.composeError}`,
		`manual: ${r.manual}`,
		`skipped: ${r.skipped}`,
		"informational published ports only: " + r.publishedOnly.length,
		"categories: " + JSON.stringify(r.categories),
		"YAML only (outside JSON baseline): " + r.yamlOnly,
		"top reasons:",
		...r.reasons.map(([reason, n]) => `  ${n}  ${reason}`),
		...OUTCOMES.flatMap((o) => [
			`${o} (${r.apps[o].length}):`,
			...r.apps[o].map((name) => `  ${name}`),
		]),
	].join("\n");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = process.argv[2];
	const source = activeSources.find(
		(s) => s === (process.argv[3] ?? "coolify"),
	);
	if (!dir || !source) {
		console.error(
			`usage: node apps/server/dist/catalog/report.js <checkout> [${activeSources.join("|")}]`,
		);
		process.exit(2);
	}
	console.log(formatReport(await runReport({ dir, source })));
}
