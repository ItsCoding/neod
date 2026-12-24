import { resolve } from "node:path";
import type { ComposeModel } from "@neo/host";
import { isLocalImageRef } from "@neo/shared";
import { composeYaml, MAX_YAML } from "./compose-yaml.js";
import { isInside } from "./layout.js";

// What a stack on another box may use (second-box phase 3, D8, as the owner answered question 1 on 2026-12-23): everything this
// server allows that stays inside the stack's own folder and its own Docker volumes, and the Docker socket. What root may do
// (privileged, devices, capabilities, the host's network) is judged by the risk check, exactly as on this server. These refusals
// are there because the files of another box cannot be seen or reached from here yet, not for security.
//
// One pure function for both sides: this server runs it in plan, the box again in apply on the model it is about to run.

export type BoxRefusalCode =
	"build" | "outside" | "env-file" | "volume" | "profile";

/** `seccomp:<file>`: Compose takes every value for the name of a file but exactly `unconfined` and `builtin`. */
export const SECCOMP_FILE = /^seccomp[:=](?!(?:unconfined|builtin)$)([\s\S]+)$/;

export interface BoxRefusal {
	code: BoxRefusalCode;
	/** The compose service it is about, when it is one's. */
	service: string | null;
}

/** The one absolute path outside its folder a stack on a box may bind. */
const SOCKETS = new Set(["/var/run/docker.sock", "/run/docker.sock"]);

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const objectsOf = (value: unknown): [string, Obj][] =>
	isObj(value)
		? Object.entries(value).map(([key, v]) => [key, isObj(v) ? v : {}])
		: [];
const each = (value: unknown): unknown[] =>
	Array.isArray(value) ? value : value === undefined ? [] : [value];

/** Whether `path`, as written from the project folder, leaves it. */
const leaves = (projectDir: string, path: string): boolean =>
	!isInside(projectDir, resolve(projectDir, path));

/** The sources of the binds of a service: the long form, and the `source:target` strings of a file as written. */
function bindsOf(service: Obj): string[] {
	const out: string[] = [];
	for (const entry of each(service.volumes)) {
		if (typeof entry === "string") {
			const [source, target] = entry.split(":");
			if (target !== undefined && source && /^[./~]|\//.test(source))
				out.push(source);
		} else if (
			isObj(entry) &&
			entry.type === "bind" &&
			typeof entry.source === "string"
		)
			out.push(entry.source);
	}
	return out;
}

/** `env_file` and `label_file`: a path, a list of paths, or of `{ path }`. */
function filesNamed(service: Obj): string[] {
	return ["env_file", "label_file"].flatMap((key) =>
		each(service[key]).flatMap((entry) =>
			typeof entry === "string"
				? [entry]
				: isObj(entry) && typeof entry.path === "string"
					? [entry.path]
					: [],
		),
	);
}

/** The `file:` of a top level `configs` or `secrets` entry. */
function fileSources(model: Obj): string[] {
	return ["configs", "secrets"].flatMap((section) =>
		objectsOf(model[section]).flatMap(([, entry]) =>
			typeof entry.file === "string" ? [entry.file] : [],
		),
	);
}

function written(text: string | undefined): Obj {
	// (what neod does not read as YAML its own walk of the file refuses; reading it here would keep the server busy)
	if (text === undefined || text.length > MAX_YAML) return {};
	const read = composeYaml(text);
	if ("why" in read || read.docs.length !== 1) return {};
	const [doc] = read.docs;
	return isObj(doc) ? doc : {};
}

/**
 * The refusals of a model for a stack on another box, each code and service once. `projectDir` is the stack's folder on that box.
 * `composeText` and `rawModel` are the file as written and the model without interpolation: Compose merges `include` and
 * `extends` away and drops an `env_file` it has read, so those are looked for there.
 */
export function boxStackRules(
	model: ComposeModel,
	projectDir: string,
	o: { composeText?: string; rawModel?: ComposeModel } = {},
): BoxRefusal[] {
	const found = new Map<string, BoxRefusal>();
	const refuse = (code: BoxRefusalCode, service: string | null): void => {
		found.set(`${code}|${service}`, { code, service });
	};
	const file = written(o.composeText);
	if (file.include !== undefined) refuse("outside", null);
	for (const doc of [
		model as unknown as Obj,
		(o.rawModel ?? {}) as Obj,
		file,
	]) {
		for (const [name, service] of objectsOf(doc.services)) {
			if (service.build !== undefined && service.build !== null)
				refuse("build", name);
			if (typeof service.image === "string" && isLocalImageRef(service.image))
				refuse("build", name);
			const binds = bindsOf(service);
			if (
				binds.some(
					(source) =>
						!SOCKETS.has(source) &&
						// a variable is judged in the resolved model
						!source.includes("$") &&
						(source.startsWith("~") || leaves(projectDir, source)),
				)
			)
				refuse("outside", name);
			// the check reads what a profile file says, and the box has no such file
			if (
				each(service.security_opt).some(
					(opt) => typeof opt === "string" && SECCOMP_FILE.test(opt),
				)
			)
				refuse("profile", name);
			if (isObj(service.extends) && service.extends.file !== undefined)
				refuse("outside", name);
			const files = filesNamed(service);
			if (files.some((path) => leaves(projectDir, path)))
				refuse("outside", name);
			else if (files.length > 0) refuse("env-file", name);
		}
		if (fileSources(doc).some((path) => leaves(projectDir, path)))
			refuse("outside", null);
		for (const [, volume] of objectsOf(doc.volumes)) {
			const options = volume.driver_opts;
			const driver = volume.driver;
			if (
				(isObj(options) && Object.keys(options).length > 0) ||
				(typeof driver === "string" && driver !== "" && driver !== "local") ||
				(volume.external !== undefined && volume.external !== false)
			)
				refuse("volume", null);
		}
		for (const [, network] of objectsOf(doc.networks))
			if (network.external !== undefined && network.external !== false)
				refuse("volume", null);
	}
	return [...found.values()];
}

/**
 * The refusals that can be read from the file alone. They come before `docker compose config`: what a box cannot have is
 * often a file that is not here either, and Compose would fail on it with a path of this server's temporary folder.
 */
export const boxWrittenRules = (
	projectDir: string,
	composeText: string,
): BoxRefusal[] =>
	boxStackRules({ services: {} } as unknown as ComposeModel, projectDir, {
		composeText,
	});

/** The paths of the resolved model whose real place the box looks at (a link in the folder can lead anywhere). */
export function bindSourcesToResolve(
	model: ComposeModel,
	projectDir: string,
): string[] {
	const sources = [
		...objectsOf(model.services).flatMap(([, service]) => bindsOf(service)),
		...fileSources(model as unknown as Obj),
	];
	return [
		...new Set(
			sources
				.filter((source) => !SOCKETS.has(source))
				.map((source) => resolve(projectDir, source)),
		),
	];
}

export function boxRefusalText(
	refusal: BoxRefusal,
	names: { box: string; thisName: string },
): string {
	const { box, thisName } = names;
	switch (refusal.code) {
		case "build":
			return `Building images on ${box} comes in a later version. Use an image from a registry, or run this stack on ${thisName}.`;
		case "outside":
			return `On ${box}, a stack can only use its own folder and Docker volumes. Files, shares and the home folder on ${box} come in a later version.`;
		case "env-file":
			return `On ${box}, an app cannot read an env_file or a label_file yet: put the variables in the stack's environment.`;
		case "profile":
			return `On ${box}, a seccomp profile file cannot be used yet. Run this stack on ${thisName}.`;
		case "volume":
			return `Volumes with driver options and external volumes or networks are not possible on ${box} yet.`;
	}
}

const STATUS =
	/^refused:(build|outside|env-file|volume|profile):([a-zA-Z0-9._-]{0,128})$/;

/** How the box says a refusal in the status of its job: a short code, no text of its own. */
export const boxRefusalStatus = (refusal: BoxRefusal): string =>
	`refused:${refusal.code}:${refusal.service ?? ""}`;

export function boxRefusalFrom(message: string): BoxRefusal | null {
	const found = STATUS.exec(message);
	if (!found) return null;
	return { code: found[1] as BoxRefusalCode, service: found[2] || null };
}
