import { createHash } from "node:crypto";
import type { CatalogApp, CatalogSource } from "@neo/shared";
import { stringify } from "yaml";
import { clean, convert, parseYaml, type Refusal, Skip } from "./coolify.js";
export type Obj = Record<string, unknown>;
export interface SourceFiles {
	id: string;
	config: string;
	compose: string;
	yamlOnly?: boolean;
	seeds?: CatalogApp["extraFiles"];
	scripts?: boolean;
	incomplete?: boolean;
	/** Dokploy's `meta.json`; for a plain Compose app, its index entry as JSON `{name, summary}`. */
	meta?: string;
}
export const object = (v: unknown): Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
export const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const plain = (v: unknown, max = 300) =>
	typeof v === "string" ? clean(v, max).trim() : "";
/** A parsed catalog file is no deeper than 64 levels and has no key that reaches into prototypes. Returns it as an object. */
export function checkDocument(doc: unknown): Obj {
	function visit(v: unknown, depth: number) {
		if (depth > 64) throw new Skip("file nested too deeply");
		if (v && typeof v === "object")
			for (const [k, value] of Object.entries(v)) {
				if (["__proto__", "constructor", "prototype"].includes(k))
					throw new Skip("unsafe key");
				visit(value, depth + 1);
			}
	}
	visit(doc, 0);
	return object(doc);
}
export function documentOf(text: string, json = false) {
	if (Buffer.byteLength(text) > 262144) throw new Skip("file too large");
	return checkDocument(json ? JSON.parse(text) : parseYaml(text));
}
export function attempt(fn: () => CatalogApp) {
	try {
		return fn();
	} catch (e) {
		return {
			skip: e instanceof Skip ? plain(e.message, 160) : "invalid source files",
		};
	}
}
export function manifest(
	source: CatalogSource,
	input: SourceFiles,
	compose: Obj,
	meta: {
		name: unknown;
		summary: unknown;
		category: unknown;
		version: unknown;
		web: CatalogApp["web"];
		manual?: string;
		guided?: boolean;
		seeds?: Set<string>;
	},
	refused?: Refusal,
) {
	const id = input.id.toLowerCase().replaceAll(".", "-");
	const app = convert(
		{
			file: id + ".yaml",
			text: stringify(compose, { lineWidth: 0, aliasDuplicateObjects: false }),
		},
		refused,
		meta,
	);
	app.source = source;
	app.key = source + "." + id;
	app.templateFile = null;
	app.icon = null;
	app.sourceHash = createHash("sha256")
		.update(JSON.stringify(input))
		.digest("hex");
	app.name = plain(meta.name, 100) || app.name;
	app.summary = plain(meta.summary);
	app.category = plain(meta.category, 80);
	app.upstreamVersion = plain(String(meta.version ?? ""), 80);
	for (const service of app.services)
		if (service.image) service.image = plain(service.image, 256);
	for (const folder of app.folders) folder.label = plain(folder.label, 120);
	for (const field of app.fields) field.label = plain(field.label, 120);
	app.manualReason =
		meta.manual ||
		(input.incomplete ? "incomplete source files" : app.manualReason);
	if (app.manualReason) app.manualReason = plain(app.manualReason, 220);
	app.level = app.manualReason ? "manual" : meta.guided ? "guided" : "basic";
	return app;
}
