import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ComposeModel, DockerDriver } from "@neo/host";
import {
	type ComposeCheck,
	type ComposeIssue,
	type ComposeService,
	hideUserinfo,
	type MountView,
	type RiskCode,
	ServiceName,
} from "@neo/shared";
import { readTextOrNull } from "./compose-file.js";
import { composeRefs } from "./compose-refs.js";
import type { HomeReport } from "./home-binds.js";
import { homeClass, plainPath } from "./home-path.js";
import { isInside } from "./layout.js";
import {
	DEFAULT_POLICY,
	type ExternalInventory,
	type Footprint,
	homeRefsOf,
	type PanelMount,
	type Policy,
	profileIssues,
	type RiskFlag,
	realPath,
	refusedPaths,
	riskFlags,
	riskKey,
	unresolvedExternal,
} from "./risk.js";
import { type Seal, unkeptSeal } from "./seal.js";
import { readStackFile } from "./stack-file.js";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export interface AnalyzeContext {
	/** The project folder: what the stack's own files (`env_file`, `include`, ...) must stay inside (a git stack: the checkout). */
	projectDir: string;
	/** The folder relative paths of the compose file start from (Compose's project directory); `projectDir` when absent. */
	baseDir?: string;
	/**
	 * The shares with the purpose `docker` (2c `StorageService.list()`): `path` is `/mnt/neo/<name>`, `mounted` is
	 * `status.state === "mounted"`. Without a storage service the list is empty and every `/mnt/neo/...` bind is a
	 * `nas-path` error.
	 */
	nasMounts: {
		name: string;
		path: string;
		mounted: boolean;
		/** The share is read-only in neo (NG): only then may its root be a bind source, and only as `:ro`. */
		readOnly?: boolean;
	}[];
	/** Compose's warnings of the interpolated `config` call. */
	warnings: string[];
	/** The model without interpolation: where the `${VARIABLES}` are read from. */
	rawModel?: ComposeModel;
	/** The address plan and projects root the network and mount policy judges by (default: the D6 values). */
	policy?: Policy;
	/** The compose file as written (and the folder its relative paths start from): `include` and `extends` are checked in it. */
	composeFile?: { path: string; base: string };
	/** The networks and volumes on the host, when the model names `external` ones (see `externalInventory`). */
	existing?: ExternalInventory | undefined;
	/** An external network or volume that is missing is an error (the deploy job) or a warning (the preview). */
	strictExternal?: boolean;
	/** The deployed stacks (and this stack's deployed revision) whose writable folders and paths are compared (I-9). */
	others?: Footprint[];
	/** The owner's panel mounts of the stack (G1-4 I-12). */
	panel?: PanelMount[];
	/**
	 * The look at every path of the model in the login user's home folder (`HomeBinds.report`). Without it a path there is
	 * only flagged, as any bind outside the roots; with it, a path nobody looked at is refused, and so is a refused one.
	 */
	home?: HomeReport | null | undefined;
	/** A home folder that is not there is an error (the deploy job: `create_host_path` is off) or a warning (the preview). */
	strictHome?: boolean;
	/**
	 * The file helper did not answer, so no home folder is known (the deploy job): every path of the model in /home is refused,
	 * the home itself and dot folders included (fail closed). Not set where no home report is made (the editor's check).
	 */
	homeDown?: boolean;
	/** What keys are made with (`serverSeal`). Absent: for a caller that reads only the codes. */
	seal?: Seal;
	/** See `ProjectDirs`: where a link of the folder may lead too, and the profiles read for this check. */
	linkHome?: string | null;
	profiles?: Map<string, Buffer | null>;
}

/** " (a link to /home/…)" for a path that is outside /home as written and in it as a real path. */
const via = (ref: { real: string | null }): string =>
	ref.real ? ` (a link to ${ref.real})` : "";

/** Errors for every host path of the model in /home when the home folder cannot be determined: nothing there is let through. */
export function homeDownIssues(
	model: ComposeModel,
	dirs: { root: string; base: string },
): ComposeIssue[] {
	return homeRefsOf(model, dirs, "/home").map((ref) => ({
		severity: "error",
		code: "refused-path",
		service: ref.service,
		message: `${ref.what} ${ref.raw}${via(ref)} is in a home folder, which cannot be looked at now (the file helper does not answer); try again when it is back`,
		line: null,
	}));
}

/**
 * Errors for the paths of the model in a home folder: one nobody looked at, one that was refused (a dot folder, a link,
 * the home itself, another user's home) and, for a mount, a folder that is not there.
 */
export function homeIssues(
	model: ComposeModel,
	dirs: { root: string; base: string },
	report: HomeReport,
	strict: boolean,
): ComposeIssue[] {
	const out: ComposeIssue[] = [];
	for (const ref of homeRefsOf(model, dirs, report.folder)) {
		const verdict = report.verdicts[ref.path];
		const refuse = (severity: "error" | "warning", message: string) =>
			out.push({
				severity,
				code: "refused-path",
				service: ref.service,
				message: `${ref.what} ${ref.raw}${via(ref)} ${message}`,
				line: null,
			});
		if (!verdict)
			refuse(
				"error",
				"is in your home folder and was not looked at: a git stack's own compose file is read inside the deploy, after the look at your home folder, so add the folder as a panel mount instead (for any other stack, deploy again from the panel)",
			);
		else if (verdict.problem !== null)
			refuse("error", `is not allowed: ${verdict.problem}`);
		else if (ref.mount && !verdict.exists)
			refuse(
				strict ? "error" : "warning",
				"is in your home folder and the folder is not there; neod does not make it for Docker",
			);
	}
	return out;
}

/**
 * What exists on the host for the `external` networks and volumes of `model` (G1-2 I-5): a stack must not reach a
 * network or volume that bypasses the checks its own definition would get. Undefined when the model has none.
 */
export async function externalInventory(
	model: ComposeModel,
	docker: Pick<DockerDriver, "networks" | "volumes">,
): Promise<ExternalInventory | undefined> {
	const external = (section: unknown) =>
		isObj(section) &&
		Object.values(section).some((v) => isObj(v) && Boolean(v.external));
	if (!external(model.networks) && !external(model.volumes)) return undefined;
	return {
		networks: external(model.networks) ? await docker.networks() : [],
		volumes: external(model.volumes) ? await docker.volumes() : [],
	};
}

export const NAS_ROOT = "/mnt/neo";

// ---- variables ----

const VARIABLE =
	/\$(?:\$|([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([^}]*))?\})/g;

interface VarUse {
	hasDefault: boolean;
	required: boolean;
	services: Set<string>;
}

/** Records every variable in `text`; the default of `${A:-${B}}` is scanned too. `$$` is an escaped dollar. */
function scanText(
	text: string,
	service: string | null,
	into: Map<string, VarUse[]>,
): void {
	for (const m of text.matchAll(VARIABLE)) {
		if (m[0] === "$$") continue;
		const name = m[1] ?? m[2];
		if (!name) continue;
		const op = m[3] ?? "";
		const uses = into.get(name) ?? [];
		uses.push({
			hasDefault: op === ":-" || op === "-" || op === ":+" || op === "+",
			required: op === ":?" || op === "?",
			services: new Set(service ? [service] : []),
		});
		into.set(name, uses);
		if (m[4]) scanText(m[4].includes("${") ? `${m[4]}}` : m[4], service, into);
	}
}

function scanValue(
	value: unknown,
	service: string | null,
	into: Map<string, VarUse[]>,
): void {
	if (typeof value === "string") scanText(value, service, into);
	else if (Array.isArray(value))
		for (const item of value) scanValue(item, service, into);
	else if (isObj(value))
		for (const item of Object.values(value)) scanValue(item, service, into);
}

const NOT_SET = /The "([A-Za-z_][A-Za-z0-9_]*)" variable is not set/;

export function variablesOf(
	raw: ComposeModel | undefined,
	warnings: string[],
): ComposeCheck["variables"] {
	const uses = new Map<string, VarUse[]>();
	if (raw) {
		for (const [name, service] of Object.entries(raw.services))
			scanValue(service, name, uses);
		for (const [key, section] of Object.entries(raw)) {
			if (key === "services" || key === "name") continue;
			scanValue(section, null, uses);
		}
	}
	for (const warning of warnings) {
		const name = NOT_SET.exec(warning)?.[1];
		if (name && !uses.has(name))
			uses.set(name, [
				{ hasDefault: false, required: false, services: new Set() },
			]);
	}
	return [...uses]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, list]) => ({
			name,
			hasDefault: list.every((u) => u.hasDefault),
			required: list.some((u) => u.required),
			usedBy: [...new Set(list.flatMap((u) => [...u.services]))].sort(),
		}));
}

// ---- services and mounts ----

function mountsOf(
	service: Obj,
	model: ComposeModel,
	ctx: AnalyzeContext,
	name: string,
	issues: ComposeIssue[],
): MountView[] {
	const out: MountView[] = [];
	const volumes = Array.isArray(service.volumes) ? service.volumes : [];
	for (const entry of volumes) {
		if (!isObj(entry)) continue;
		const target = typeof entry.target === "string" ? entry.target : "";
		const readOnly = entry.read_only === true;
		const source = typeof entry.source === "string" ? entry.source : null;
		if (entry.type === "tmpfs") {
			out.push({
				kind: "tmpfs",
				source: null,
				target,
				readOnly,
				origin: "compose",
				exists: null,
				nas: null,
				service: name,
			});
		} else if (entry.type === "bind" && source !== null) {
			const absolute = isAbsolute(source)
				? resolve(source)
				: resolve(ctx.baseDir ?? ctx.projectDir, source);
			const nas = nasOf(absolute, ctx, name, issues, readOnly);
			out.push({
				kind: nas ? "nas" : "bind",
				source: absolute,
				target,
				readOnly,
				origin: "compose",
				// a folder in the home is not visible to neo: the file helper's answer, or not there
				exists: nas
					? nas.mounted
					: ctx.home && homeClass(ctx.home.folder, absolute)
						? (ctx.home.verdicts[plainPath(absolute)]?.exists ?? false)
						: existsSync(realPath(absolute)),
				nas,
				service: name,
			});
		} else if (entry.type === "volume") {
			const top = isObj(model.volumes)
				? model.volumes[source ?? ""]
				: undefined;
			const opts = isObj(top) && isObj(top.driver_opts) ? top.driver_opts : {};
			out.push({
				kind: opts.type === "nfs" ? "nfs-volume" : "volume",
				source,
				target,
				readOnly,
				origin: "compose",
				exists: null,
				nas: null,
				service: name,
			});
		}
	}
	return out;
}

/** The NAS share a bind source lives on; issues for a source below `/mnt/neo` that is not allowed. */
function nasOf(
	source: string,
	ctx: AnalyzeContext,
	service: string,
	issues: ComposeIssue[],
	readOnly: boolean,
): { mount: string; mounted: boolean } | null {
	if (source !== NAS_ROOT && !source.startsWith(`${NAS_ROOT}/`)) return null;
	const rest = source.slice(NAS_ROOT.length + 1);
	const [name = "", ...sub] = rest.split("/");
	const share = ctx.nasMounts.find((m) => m.name === name);
	const error = (code: "nas-path" | "nas-down", message: string) =>
		issues.push({ severity: "error", code, service, message, line: null });
	if (!share) {
		error(
			"nas-path",
			`${source} is not on a NAS share that Docker may use (Disk > NAS shares, purpose Docker)`,
		);
		return null;
	}
	if (sub.filter(Boolean).length === 0) {
		// NG: the root of a read-only share, mounted `:ro`, is the one whole-share bind that is allowed
		if (!share.readOnly)
			error(
				"nas-path",
				`mount a folder inside the share ${name}, not the whole share`,
			);
		else if (!readOnly)
			error(
				"nas-path",
				`the whole share ${name} is read-only: mount it read-only (add :ro)`,
			);
	}
	if (!share.mounted)
		error(
			"nas-down",
			`the NAS share ${name} is not mounted: the stack does not start until it is`,
		);
	return { mount: name, mounted: share.mounted };
}

const asPort = (value: unknown): number | null => {
	const n = typeof value === "string" ? Number(value) : value;
	return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
};

function serviceOf(
	name: string,
	service: Obj,
	model: ComposeModel,
	ctx: AnalyzeContext,
	issues: ComposeIssue[],
): ComposeService {
	const ports: ComposeService["ports"] = [];
	for (const p of Array.isArray(service.ports) ? service.ports : []) {
		if (!isObj(p)) continue;
		const container = asPort(p.target);
		if (container !== null)
			ports.push({
				container,
				protocol: p.protocol === "udp" ? "udp" : "tcp",
			});
	}
	const exposes = (Array.isArray(service.expose) ? service.expose : [])
		.map((e) => asPort(String(e).split("/")[0]))
		.filter((n): n is number => n !== null);
	return {
		name: ServiceName.safeParse(name).success ? name : name.slice(0, 63),
		image: typeof service.image === "string" ? service.image : null,
		build: service.build !== undefined && service.build !== null,
		ports,
		exposes,
		networkMode:
			typeof service.network_mode === "string" ? service.network_mode : null,
		mounts: mountsOf(service, model, ctx, name, issues),
	};
}

const WARNING_LIMIT = 300;

/**
 * Reads the normalised model (Compose has merged the files, resolved relative paths and interpolated): the service
 * summary, mounts (NAS shares recognised by path), the `${VARIABLES}` of the raw model, D7 refusals (errors) and D8
 * flags. The interpolated model is only read here, never logged or returned.
 */
export function analyzeCompose(
	model: ComposeModel,
	ctx: AnalyzeContext,
): ComposeCheck & {
	flags: RiskFlag[];
} {
	const issues: ComposeIssue[] = [];
	const dirs = {
		root: ctx.projectDir,
		base: ctx.baseDir ?? ctx.projectDir,
		linkHome: ctx.linkHome ?? null,
		profiles: ctx.profiles ?? new Map<string, Buffer | null>(),
	};
	const seal = ctx.seal ?? unkeptSeal;
	const services = Object.entries(model.services).map(([name, value]) =>
		serviceOf(name, isObj(value) ? value : {}, model, ctx, issues),
	);
	issues.push(
		...refusedPaths(model, dirs, ctx.rawModel, ctx.policy, ctx.existing),
		...profileIssues(model, dirs),
	);
	if (ctx.home)
		issues.push(...homeIssues(model, dirs, ctx.home, ctx.strictHome === true));
	else if (ctx.homeDown) issues.push(...homeDownIssues(model, dirs));
	if (ctx.composeFile) {
		const { path: composeFile, base } = ctx.composeFile;
		issues.push(
			...composeRefs({
				composeFile,
				base,
				projectDir: ctx.projectDir,
				// What a stack's folder holds was judged before Compose read it (`composeReads`, which says why not); here
				// what neod does not read says nothing. For a stack on another box these paths are that box's.
				read: (path, max) => {
					try {
						// (the text of an inline stack that is checked in a private folder of neod's own)
						return path === composeFile && !isInside(ctx.projectDir, path)
							? readTextOrNull(path)
							: readStackFile(
									path,
									{ root: ctx.projectDir, home: ctx.linkHome ?? null },
									max,
								);
					} catch {
						return null;
					}
				},
				refusal: () => null,
			}).issues,
		);
	}
	for (const message of unresolvedExternal(model, ctx.existing))
		issues.push({
			severity: ctx.strictExternal ? "error" : "warning",
			code: "network-policy",
			service: null,
			message,
			line: null,
		});
	const flags = riskFlags(
		model,
		dirs,
		ctx.home
			? { ...(ctx.policy ?? DEFAULT_POLICY), home: ctx.home.folder }
			: ctx.policy,
		ctx.existing,
		ctx.others,
		ctx.panel,
		seal,
	);
	for (const warning of ctx.warnings) {
		const unset = NOT_SET.exec(warning)?.[1];
		issues.push({
			severity: "warning",
			code: unset ? "variable" : "syntax",
			service: null,
			message: unset
				? `${unset} has no value yet`
				: warning.slice(0, WARNING_LIMIT),
			line: null,
		});
	}
	return {
		ok: !issues.some((i) => i.severity === "error"),
		// a sentence or a mount can hold a secret variable's value or a share with its password in it
		issues: issues.map((i) => ({
			...i,
			message: seal.hide(hideUserinfo(i.message)),
		})),
		services: services.map((s) => ({
			...s,
			mounts: s.mounts.map((m) => ({
				...m,
				source: m.source === null ? null : seal.hide(hideUserinfo(m.source)),
			})),
		})),
		variables: variablesOf(ctx.rawModel, ctx.warnings),
		risks: [...new Set(flags.map((f) => f.code))],
		riskKeys: flags.filter((f) => f.code !== "published_ports").map(riskKey),
		flags,
	};
}
