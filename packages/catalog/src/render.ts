// An app of the catalog with the owner's choices: the compose text of the stack and its variables. No value is written
// into the compose text: what the owner typed and what neo made are variables of the stack (Compose does not interpolate
// a value again), and only folders replace volumes.

import {
	type CatalogApp,
	type CatalogFolder,
	catalogFieldError,
	catalogRepository,
	type EnvVarInput,
	type FolderChoice,
	NeoError,
} from "@neo/shared";
import { parse, stringify } from "yaml";
import { splitShort } from "./coolify.js";
import {
	generate,
	isAddressKind,
	kindOf,
	type ServiceKind,
} from "./generate.js";
import { folderOwnersOf, withOwners } from "./owner.js";
import { referencesOf } from "./variables.js";

export interface AddressContext {
	primaryUrl: string;
	primaryHost: string;
}

export interface RenderChoice {
	values: Record<string, string>;
	/** The fields the owner chose to leave empty (those with `emptyNeedsConfirm`); a name that is no field is of no interest. */
	confirmedEmpty?: readonly string[];
	folders: FolderChoice[];
	address: AddressContext;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (message: string): NeoError => new NeoError("INVALID", message);

/** The folder path of each volume the owner moved to a folder. */
function pathsByVolume(
	folders: CatalogFolder[],
	choices: FolderChoice[],
): Map<string, string> {
	const out = new Map<string, string>();
	for (const choice of choices) {
		const folder = folders.find((f) => f.id === choice.id);
		if (!folder) throw invalid("the app has no such folder");
		if (choice.path === null) continue;
		const before = out.get(folder.volume);
		if (before !== undefined && before !== choice.path)
			throw invalid(
				`${folder.label} is one volume used in two places: it takes one folder`,
			);
		out.set(folder.volume, choice.path);
	}
	return out;
}

/** A volume mount as a bind of `path`, in the long form (a `:` in the path must not split it). */
function bindOf(path: string, target: string, readOnly: boolean): Obj {
	return {
		type: "bind",
		source: path.replaceAll("$", "$$$$"),
		target,
		...(readOnly ? { read_only: true } : {}),
		bind: { create_host_path: true },
	};
}

function replaceMount(entry: unknown, paths: Map<string, string>): unknown {
	if (typeof entry === "string") {
		const [source = "", target, mode = ""] = splitShort(entry);
		const path = paths.get(source);
		return path === undefined || target === undefined
			? entry
			: bindOf(path, target, mode.split(",").includes("ro"));
	}
	if (isObj(entry) && entry.type === "volume") {
		const path = paths.get(String(entry.source));
		if (path !== undefined)
			return bindOf(path, String(entry.target), entry.read_only === true);
	}
	return entry;
}

function withFolders(compose: Obj, paths: Map<string, string>): Obj {
	if (paths.size === 0) return compose;
	for (const service of Object.values(compose.services as Obj))
		if (isObj(service) && Array.isArray(service.volumes))
			service.volumes = service.volumes.map((e) => replaceMount(e, paths));
	if (isObj(compose.volumes)) {
		const left = Object.entries(compose.volumes).filter(
			([name]) => !paths.has(name),
		);
		if (left.length > 0) compose.volumes = Object.fromEntries(left);
		else delete compose.volumes;
	}
	return compose;
}

export function renderApp(
	app: CatalogApp,
	choice: RenderChoice,
	random: (bytes: number) => Uint8Array,
): {
	compose: string;
	env: EnvVarInput[];
	/** The user that writes each volume moved to a folder, where there is exactly one (by volume). */
	folderOwners: Record<string, string>;
} {
	const format = catalogRepository(app.source).format;
	const fields = new Map(app.fields.map((f) => [f.key, f]));
	for (const key of Object.keys(choice.values))
		if (!fields.has(key) || fields.get(key)?.type === "generated")
			throw invalid(`${app.name} has no setting called ${key}`);
	// neo wrote this text itself, so no key is twice; the library's check for that is quadratic
	const compose = parse(app.compose, {
		maxAliasCount: 100,
		uniqueKeys: false,
	}) as Obj;
	const env: EnvVarInput[] = [];
	const add = (key: string, value: string, secret: boolean) => {
		if (/[\r\n\0]/.test(value))
			throw invalid(`${key} must be one line of text`);
		env.push({ key, value, kind: secret ? "secret" : "plain" });
	};

	// the variables of the stack that hold the install address, by format
	const addressNames =
		format === "runtipi"
			? [
					"APP_DOMAIN",
					"APP_HOST",
					"APP_LOCAL_DOMAIN",
					"APP_PROTOCOL",
					"APP_PORT",
				]
			: format === "dokploy" || format === "caprover"
				? ["APP_DOMAIN"]
				: [];
	const done = new Set<string>();
	for (const { name } of referencesOf(compose.services)) {
		if (addressNames.includes(name)) {
			if (!done.has(name)) {
				done.add(name);
				const url = new URL(choice.address.primaryUrl);
				add(
					name,
					name === "APP_PROTOCOL"
						? url.protocol.slice(0, -1)
						: name === "APP_PORT"
							? url.port || (url.protocol === "https:" ? "443" : "80")
							: choice.address.primaryHost,
					false,
				);
			}
			continue;
		}
		const kind = kindOf(name);
		if (!kind || !isAddressKind(kind) || done.has(name)) continue;
		done.add(name);
		add(
			name,
			kind === "URL" ? choice.address.primaryUrl : choice.address.primaryHost,
			false,
		);
	}
	for (const field of app.fields) {
		if (field.type === "generated") {
			add(
				field.key,
				generate(field.generator as ServiceKind, random).slice(0, field.length),
				true,
			);
			continue;
		}
		const value = Object.hasOwn(choice.values, field.key)
			? (choice.values[field.key] ?? "")
			: "";
		const error = catalogFieldError(field, value, choice.confirmedEmpty);
		if (error) throw invalid(error);
		if (!value) continue;
		if (format !== "coolify" || value !== field.default)
			add(field.key, value, field.type === "secret");
	}

	const paths = pathsByVolume(app.folders, choice.folders);
	const variables = new Map(env.map((e) => [e.key, e.value]));
	// asked before the folders replace the volumes
	const folderOwners = folderOwnersOf(
		compose,
		variables,
		new Set(paths.keys()),
	);
	const result = withOwners(withFolders(compose, paths), variables);
	return {
		folderOwners,
		compose: stringify(result, {
			aliasDuplicateObjects: false,
			lineWidth: 0,
		}),
		env,
	};
}
