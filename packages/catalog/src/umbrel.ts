import type { CatalogSource } from "@neo/shared";
import { takeLiteralSecrets, withSecretFields } from "./compose.js";
import { type Refusal, splitShort } from "./coolify.js";
import {
	array,
	attempt,
	documentOf,
	manifest,
	object,
	plain,
	type SourceFiles,
} from "./source.js";

function environment(raw: unknown) {
	if (!Array.isArray(raw)) return object(raw);
	return Object.fromEntries(
		raw.map(String).map((s) => {
			const i = s.indexOf("=");
			return i < 0 ? [s, null] : [s.slice(0, i), s.slice(i + 1)];
		}),
	);
}
export function convertUmbrel(
	input: SourceFiles,
	refused?: Refusal,
	source: CatalogSource = "umbrel",
) {
	return attempt(() => {
		const meta = documentOf(input.config);
		const doc = documentOf(input.compose);
		const services = object(doc.services);
		const proxy = services.app_proxy;
		const env = environment(object(proxy).environment);
		delete services.app_proxy;
		const host = plain(env.APP_HOST, 200);
		const port = Number(env.APP_PORT);
		const names = Object.keys(services);
		const service =
			names.find(
				(n) =>
					host === n ||
					host === input.id + "_" + n + "_1" ||
					object(services[n]).container_name === host,
			) ?? (names.length === 1 ? names[0] : undefined);
		const web =
			service && Number.isInteger(port) && port >= 1 && port <= 65535
				? { service, port }
				: null;
		const dependencies = meta.dependencies;
		const manual = input.scripts
			? "requires exports.sh or hooks"
			: dependencies && Object.keys(Object(dependencies)).length
				? "depends on another app"
				: proxy && !web
					? "cannot resolve app proxy"
					: "";
		const owners = new Map(names.map((n) => [input.id + "_" + n + "_1", n]));
		const personal = new Set<string>();
		for (const [name, s] of Object.entries(services)) {
			const spec = object(s);
			delete spec.container_name;
			if (spec.volumes)
				spec.volumes = array(spec.volumes).map((v) => {
					const parts = typeof v === "string" ? splitShort(v) : [];
					const mount = object(v);
					const path = String(mount.source ?? parts[0] ?? "");
					const storage =
						/^\$(?:\{UMBREL_ROOT\}|UMBREL_ROOT)\/data\/storage(?=\/|$)/;
					if (storage.test(path))
						personal.add(name + ":" + String(mount.target ?? parts[1]));
					const source = path
						.replace(storage, "./shared")
						.replace(/^\$(?:\{APP_DATA_DIR\}|APP_DATA_DIR)(?=\/|$)/, ".");
					if (source === path) return v;
					return typeof v === "string"
						? [source, ...parts.slice(1)].join(":")
						: { ...mount, source };
				});
			// Use service DNS even when the owner chooses a different stack name.
			if (spec.environment) {
				const entries = environment(spec.environment);
				spec.environment = Object.fromEntries(
					Object.entries(entries).map(([k, v]) => [
						k,
						typeof v === "string"
							? v.replace(/[a-zA-Z0-9_-]+/g, (word) => owners.get(word) ?? word)
							: v,
					]),
				);
			}
		}
		// a password the template ships as text (`POSTGRES_PASSWORD: freedom`) is generated, not installed as written
		let secretReason: string | undefined;
		const { compose, fields: made } = takeLiteralSecrets(doc, (reason) => {
			secretReason ??= reason;
		});
		const app = manifest(
			source,
			input,
			compose,
			{
				name: meta.name,
				summary: meta.tagline ?? meta.description,
				category: meta.category,
				version: meta.version,
				web,
				manual: manual || secretReason,
			},
			refused,
		);
		withSecretFields(app, made);
		for (const folder of app.folders)
			if (personal.has(folder.id)) folder.kind = "user";
		for (const field of app.fields)
			if (field.key === "APP_SEED" || field.key === "APP_PASSWORD") {
				field.type = "generated";
				field.generator = field.key === "APP_SEED" ? "HEX_64" : "PASSWORD";
				field.default = null;
				field.required = false;
			}
		return app;
	});
}
