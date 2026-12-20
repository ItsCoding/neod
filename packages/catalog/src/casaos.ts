import type { CatalogSource } from "@neo/shared";
import { takeLiteralSecrets, withSecretFields } from "./compose.js";
import { type Refusal, Skip, splitShort } from "./coolify.js";
import {
	array,
	attempt,
	documentOf,
	manifest,
	object,
	plain,
	type SourceFiles,
} from "./source.js";

/**
 * A LinuxServer image, as the store categories read it (a desktop on port 3000/3001). The desktop mark and its no-login note
 * come from `convert()` in coolify.ts, for every format; this pattern only feeds `categories.ts`.
 */
export const LINUXSERVER_IMAGE = /^(?:lscr\.io\/|ghcr\.io\/)?linuxserver\//;

function english(value: unknown) {
	return plain(object(value).en_US ?? object(value).en_GB ?? value, 500);
}
function targetPort(ports: unknown, published: number) {
	for (const port of array(ports)) {
		const p = object(port);
		const [left = "", protocol = "tcp"] = String(port).split("/");
		const parts = splitShort(left);
		if (
			(p.protocol ?? protocol) === "tcp" &&
			Number(p.published ?? parts.at(-2)) === published
		)
			return Number(p.target ?? parts.at(-1));
	}
	return published;
}
export function convertCasaOS(
	input: SourceFiles,
	refused?: Refusal,
	source: CatalogSource = "casaos",
) {
	return attempt(() => {
		const id = input.id.toLowerCase().replaceAll(".", "-");
		if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(id))
			throw new Skip("invalid app id");
		const doc = documentOf(input.compose);
		const meta = object(doc["x-casaos"]);
		delete doc["x-casaos"];
		delete doc.name;
		const services = object(doc.services);
		const main = plain(meta.main, 100) || Object.keys(services)[0] || "";
		const port = targetPort(
			object(services[main]).ports,
			Number(meta.port_map),
		);
		const web =
			Object.hasOwn(services, main) &&
			Number.isInteger(port) &&
			port > 0 &&
			port <= 65535
				? { service: main, port }
				: null;
		const kinds = new Map<string, "user" | "app">();
		const labels = new Map<string, string>();
		for (const [name, raw] of Object.entries(services)) {
			const s = object(raw);
			const hints = object(s["x-casaos"]);
			delete s["x-casaos"];
			delete s.container_name;
			for (const entry of array(hints.volumes)) {
				const v = object(entry);
				labels.set(name + ":" + String(v.container), english(v.description));
			}
			for (const entry of array(hints.envs)) {
				const v = object(entry);
				labels.set(String(v.container), english(v.description));
			}
			if (s.volumes)
				s.volumes = array(s.volumes).map((raw) => {
					const v = object(raw);
					const parts = typeof raw === "string" ? splitShort(raw) : [];
					const path = String(v.source ?? parts[0] ?? "").replace(
						/\$(?:AppID\b|\{AppID\})/g,
						id,
					);
					const target = String(v.target ?? parts[1] ?? "");
					if (!path.startsWith("/DATA/") && path !== "/DATA") return raw;
					const appData = path.startsWith("/DATA/AppData/");
					kinds.set(name + ":" + target, appData ? "app" : "user");
					const source = appData
						? "." + path
						: "./personal-" + path.slice(1).replaceAll("/", "-");
					if (!labels.get(name + ":" + target))
						labels.set(name + ":" + target, plain(path, 120));
					if (typeof raw === "string")
						return [source, ...parts.slice(1)].join(":");
					return {
						...v,
						source,
						type: "bind",
						...(/_v[0-9]+\.[0-9]+$/.test(path) ? { is_directory: true } : {}),
					};
				});
		}
		// a default password the template ships (`PASSWORD: casaos`) is generated, not installed as written
		let manual: string | undefined;
		const { compose, fields: made } = takeLiteralSecrets(doc, (reason) => {
			manual ??= reason;
		});
		const app = manifest(
			source,
			input,
			compose,
			{
				name: english(meta.title),
				summary: english(meta.tagline) || english(meta.description),
				category: meta.category,
				version: meta.version,
				web,
				guided: true,
				...(manual ? { manual } : {}),
			},
			refused,
		);
		withSecretFields(app, made);
		for (const folder of app.folders) {
			folder.kind = kinds.get(folder.id) ?? folder.kind;
			folder.label = labels.get(folder.id) || folder.label;
		}
		for (const field of app.fields) {
			field.label = labels.get(field.key) || field.label;
			if (field.key === "PUID" || field.key === "PGID") {
				field.default = "1000";
				field.format = "number";
			}
			if (field.key === "TZ") field.default = "UTC";
			if (field.key === "AppID") field.default = id;
		}
		const note = english(
			object(meta.tips).before_install ?? meta.before_install,
		);
		// the desktop mark and its note come from `convert()`, for every format
		const notes = [note, ...(app.notes ?? [])].filter(Boolean);
		if (notes.length > 0) app.notes = notes;
		return app;
	});
}
