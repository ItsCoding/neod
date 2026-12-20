import { type CatalogApp, type CatalogSource, EnvKey } from "@neo/shared";
import { takeLiteralSecrets, withSecretFields } from "./compose.js";
import { type Refusal, Skip } from "./coolify.js";
import { isPlaceholder } from "./placeholders.js";
import { appearsIn } from "./secrets.js";
import {
	array,
	attempt,
	documentOf,
	manifest,
	type Obj,
	object,
	plain,
	type SourceFiles,
} from "./source.js";

const dataRoot = "${APP_DATA_DIR}";
const sharedRoot = "${ROOT_FOLDER_HOST}";
const keys = new Set(
	"image command user networkMode privileged capAdd stopGracePeriod devices hostname tty securityOpt entrypoint logging stdinOpen sysctls deploy pid stopSignal capDrop workingDir shmSize ulimits dependsOn".split(
		" ",
	),
);
const snake = (k: string) => k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
export function convertRuntipi(
	input: SourceFiles,
	refused?: Refusal,
	source: CatalogSource = "runtipi",
) {
	return attempt(() => {
		const config = documentOf(input.config, true);
		const doc = documentOf(input.compose, !input.yamlOnly);
		const meta = {
			name: config.name,
			summary: config.short_desc ?? config.description,
			category: array(config.categories).join(","),
			version: config.version,
		};
		if (input.yamlOnly)
			return manifest(
				source,
				input,
				doc,
				{ ...meta, web: null, manual: "YAML-only Runtipi template" },
				refused,
			);
		if (doc.schemaVersion !== 2)
			throw new Skip("unsupported dynamic compose schema");
		const services = new Map<string, Obj>();
		const seeds = new Set<string>();
		const files = input.seeds ?? [];
		if (
			files.length > 128 ||
			files.reduce((n, f) => n + f.base64.length, 0) > 1400000
		)
			throw new Skip("too many seed files");
		for (const f of files)
			if (
				!f.path.startsWith("data/") ||
				f.path
					.split("/")
					.some(
						(part) =>
							!/^[-a-zA-Z0-9_.]{1,120}$/.test(part) ||
							part === "." ||
							part === "..",
					)
			)
				throw new Skip("invalid seed path");
		let web: CatalogApp["web"] = null;
		const user = new Set<string>();
		let outside = false;
		for (const raw of array(doc.services)) {
			const s = object(raw);
			const name = plain(s.name, 100);
			if (!name || services.has(name))
				throw new Skip("missing or duplicate service");
			const service = Object.fromEntries(
				Object.entries(s)
					.filter(([k]) => keys.has(k))
					.map(([k, v]) => [snake(k), v]),
			);
			services.set(name, service);
			const port = Number(s.internalPort);
			if (s.isMain && Number.isInteger(port) && port > 0 && port <= 65535)
				web = { service: name, port };
			if (s.healthCheck)
				service.healthcheck = Object.fromEntries(
					Object.entries(object(s.healthCheck)).map(([k, v]) => [snake(k), v]),
				);
			if (s.environment)
				service.environment = Object.fromEntries(
					array(s.environment).map((item) => {
						const e = object(item);
						return [String(e.key), String(e.value ?? "")];
					}),
				);
			if (s.addPorts)
				service.ports = array(s.addPorts).flatMap((item) => {
					const p = object(item);
					const address =
						(p.interface ? String(p.interface) + ":" : "") +
						String(p.hostPort) +
						":" +
						String(p.containerPort);
					return [
						...(p.tcp || !p.udp ? [address] : []),
						...(p.udp ? [address + "/udp"] : []),
					];
				});
			if (s.volumes)
				service.volumes = array(s.volumes).map((item) => {
					const v = object(item);
					let path = String(v.hostPath);
					if (path.split("/").includes("..")) outside = true;
					if (path === dataRoot) path = "./app-state";
					else if (path.startsWith(dataRoot + "/")) {
						path = "." + path.slice(dataRoot.length);
						if (
							files.some(
								(f) =>
									"./" + f.path === path ||
									("./" + f.path).startsWith(path + "/"),
							)
						)
							seeds.add(path);
					} else if (path === sharedRoot || path.startsWith(sharedRoot + "/")) {
						path =
							"./personal" + path.slice(sharedRoot.length).replaceAll("/", "-");
						user.add(name + ":" + String(v.containerPath));
					}
					return (
						path + ":" + String(v.containerPath) + (v.readOnly ? ":ro" : "")
					);
				});
		}
		// a password the template ships as text is generated, not installed as written
		let secretReason: string | undefined;
		const {
			compose,
			fields: made,
			replaced,
		} = takeLiteralSecrets(
			{ services: Object.fromEntries(services) },
			(reason) => {
				secretReason ??= reason;
			},
		);
		// a seed is written as it is, so it cannot say the password the app now generates
		if (
			files.some((f) =>
				appearsIn(Buffer.from(f.base64, "base64").toString(), replaced),
			)
		)
			secretReason ??= "has a file that uses a secret";
		const app = manifest(
			source,
			input,
			compose,
			{ ...meta, web, guided: true, seeds, manual: secretReason },
			refused,
		);
		withSecretFields(app, made);
		if (!app.category)
			app.tags = app.summary
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.filter(Boolean)
				.slice(0, 20);
		if (outside) {
			app.manualReason = "mount points outside the app directory";
			app.level = "manual";
		} else if (
			files.some(
				(f) =>
					/\.(?:sh|bash|js|py|pl|php|ps1)$/i.test(f.path) ||
					Buffer.from(f.base64.slice(0, 4), "base64")
						.subarray(0, 2)
						.toString() === "#!",
			)
		) {
			app.manualReason = "startup script in seed data";
			app.level = "manual";
		} else if (files.length && app.level !== "manual") {
			app.extraFiles = files;
			app.requiresProjectBackup = true;
		}
		for (const f of app.folders) f.kind = user.has(f.id) ? "user" : "app";
		const forms = new Map(
			array(config.form_fields).map((raw) => {
				const f = object(raw);
				return [String(f.env_variable), f];
			}),
		);
		app.fields = app.fields.filter(
			(f) =>
				![
					"APP_DOMAIN",
					"APP_HOST",
					"APP_LOCAL_DOMAIN",
					"APP_PROTOCOL",
					"APP_PORT",
				].includes(f.key),
		);
		for (const field of app.fields) {
			const f = forms.get(field.key);
			if (!f) {
				if (["TZ", "APP_ID", "PUID", "PGID"].includes(field.key))
					field.default =
						field.key === "TZ"
							? "UTC"
							: field.key === "APP_ID"
								? app.appId
								: "1000";
				continue;
			}
			if (!EnvKey.safeParse(field.key).success)
				throw new Skip("invalid setting");
			field.label = plain(f.label, 100) || field.label;
			if (f.type === "random") {
				const length = Number(f.min ?? 32);
				field.length =
					Number.isInteger(length) && length >= 16 && length <= 128
						? length
						: 32;
				field.type = "generated";
				field.generator = "BASE64_128";
				field.default = null;
				field.required = false;
			} else {
				if (f.type === "password") field.type = "secret";
				if (f.type === "boolean" || f.type === "email" || f.type === "number")
					field.format = f.type;
				if (f.type === "number") {
					for (const key of ["min", "max"] as const) {
						const bound = f[key];
						if (typeof bound === "number" && Number.isFinite(bound))
							field[key] = bound;
					}
				}
				// Never compile patterns from an upstream catalog.
				const options = array(f.options);
				if (options.length) {
					field.options = options.map((raw) => {
						const option = object(raw);
						const value = option.value ?? raw;
						if (
							typeof value !== "string" &&
							typeof value !== "number" &&
							typeof value !== "boolean"
						)
							throw new Skip("invalid setting option");
						return {
							value: String(value),
							label: plain(option.label, 100) || String(value),
						};
					});
				}
				if (f.type === "boolean" && field.default != null)
					field.default = field.default.replace(/^['"]|['"]$/g, "");
				if (field.type === "secret") field.default = null;
				else if (f.default != null)
					field.default = plain(String(f.default), 500);
				// a placeholder is no default: the owner types a value
				if (field.default !== null && isPlaceholder(field.default)) {
					field.default = null;
					field.required = true;
				} else if (
					field.default === "" &&
					f.required !== true &&
					!field.required
				) {
					// the form says the default is empty: the owner types a value or leaves it empty on purpose
					field.default = null;
					field.emptyNeedsConfirm = true;
				} else
					field.required =
						field.required || (f.required === true && field.default === null);
			}
		}
		return app;
	});
}
