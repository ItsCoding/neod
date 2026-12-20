// A new docker volume belongs to root: an app that runs as another user cannot write into it. For each such service a
// one-shot service sets the owner first. It mounts only named volumes of this app, so a folder the owner chose (a bind)
// and everything else on the host is out of its reach.

import { ONESHOT_LABEL } from "@neo/shared";
import { splitShort } from "./coolify.js";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** busybox 1.37.0, the multi-arch index. */
export const BUSYBOX =
	"busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";

/** A number, or one variable with an optional default or message. */
const ID = /^(?:(\d+)|\$\{([A-Za-z_]\w*)(?:(:?[-?])([^${}]*))?\})$/;
/** `uid:gid`, where a `:` inside `${…}` does not split. */
const PAIR = /^(\$\{[^{}]*\}|[^:]*)(?::(.*))?$/;
/** The `:` between the two, outside `${…}`. */
const PART = /:(?![^{}]*\})/;

/** The number `part` stands for with these variables; null when it is none. */
function idOf(part: string, env: ReadonlyMap<string, string>): number | null {
	const [, number, name = "", op, arg = ""] = ID.exec(part) ?? [];
	const text =
		number ?? (env.get(name) || (op?.endsWith("-") ? arg : undefined));
	return text !== undefined && /^\d+$/.test(text) ? Number(text) : null;
}

function environmentOf(service: Obj): Map<string, string> {
	const { environment } = service;
	if (Array.isArray(environment))
		return new Map(
			environment.map((entry) => {
				const [name = "", ...value] = String(entry).split("=");
				return [name, value.join("=")];
			}),
		);
	return new Map(
		isObj(environment)
			? Object.entries(environment).map(([k, v]) => [k, String(v ?? "")])
			: [],
	);
}

/**
 * `uid` or `uid:gid` as the compose file says it, when both are numbers and the user is not root. A user given by name
 * is left alone: only the app's own image knows its number.
 */
function ownerOf(
	service: Obj,
	env: ReadonlyMap<string, string>,
): string | null {
	const user = String(service.user ?? "");
	if (user !== "" && user !== "root") {
		const [, uid = "", gid] = PAIR.exec(user) ?? [];
		const id = idOf(uid, env);
		if (id === null || (gid !== undefined && idOf(gid, env) === null))
			return null;
		if (id > 0) return user;
	}
	// started as root, or nothing said: the images that read PUID switch to it themselves
	const variables = environmentOf(service);
	const puid = variables.get("PUID") ?? "";
	const pgid = variables.get("PGID");
	if (!idOf(puid, env)) return null;
	return pgid !== undefined && idOf(pgid, env) !== null
		? `${puid}:${pgid}`
		: puid;
}

/** The named volumes of this app that `service` mounts and writes. */
function writtenBy(service: Obj, own: ReadonlySet<string>): string[] {
	const mounts = Array.isArray(service.volumes) ? service.volumes : [];
	const names = mounts.flatMap((entry) => {
		if (typeof entry === "string") {
			const [source = "", target, mode = ""] = splitShort(entry);
			return target !== undefined && !mode.split(",").includes("ro")
				? [source]
				: [];
		}
		return isObj(entry) && entry.type === "volume" && entry.read_only !== true
			? [String(entry.source)]
			: [];
	});
	return [...new Set(names)].filter((name) => own.has(name));
}

/**
 * A volume with a name, a driver or `external` may be somebody else's data: only the others are this app's own.
 */
const ownVolumes = (compose: Obj): Set<string> =>
	new Set(
		Object.entries(isObj(compose.volumes) ? compose.volumes : {}).flatMap(
			([name, def]) =>
				def === null ||
				(isObj(def) &&
					!def.external &&
					!def.name &&
					!def.driver &&
					!def.driver_opts)
					? [name]
					: [],
		),
	);

/** The services with a user of their own, and which of `own` each writes. */
const usersOf = (
	compose: Obj,
	env: ReadonlyMap<string, string>,
	own: ReadonlySet<string>,
) =>
	Object.entries(compose.services as Obj).flatMap(([name, service]) => {
		if (!isObj(service)) return [];
		const owner = ownerOf(service, env);
		return owner === null
			? []
			: [{ name, service, owner, volumes: writtenBy(service, own) }];
	});

/**
 * For each of `moved` (volumes that become a folder of the owner): the one user that writes it, as numbers. Asked of
 * the compose file before the folders replace the volumes; the server decides with it what to do with a new folder.
 */
export function folderOwnersOf(
	compose: Obj,
	env: ReadonlyMap<string, string>,
	moved: ReadonlySet<string>,
): Record<string, string> {
	const own = new Set([...ownVolumes(compose)].filter((v) => moved.has(v)));
	const users = usersOf(compose, env, own);
	return Object.fromEntries(
		[...own].flatMap((volume) => {
			const owners = new Set(
				users
					.filter((u) => u.volumes.includes(volume))
					.map((u) =>
						u.owner
							.split(PART)
							.map((part) => idOf(part, env))
							.join(":"),
					),
			);
			const [owner] = owners;
			return owners.size === 1 && owner ? [[volume, owner]] : [];
		}),
	);
}

/** Adds the one-shot services to `compose`, after the folders the owner chose have replaced their volumes. */
export function withOwners(
	compose: Obj,
	env: ReadonlyMap<string, string>,
): Obj {
	const services = compose.services as Obj;
	const users = usersOf(compose, env, ownVolumes(compose));
	for (const { name, service, owner, volumes } of users) {
		// two different users of one volume: neither gets it
		const mine = volumes.filter((volume) =>
			users.every((u) => u.owner === owner || !u.volumes.includes(volume)),
		);
		if (mine.length === 0) continue;
		let oneShot = `neo-owner-${name}`.slice(0, 60);
		for (let n = 2; oneShot in services; n++)
			oneShot = `neo-owner-${name}`.slice(0, 60) + `-${n}`;
		const paths = mine.map((_, i) => `/neo-volumes/${i}`);
		services[oneShot] = {
			image: BUSYBOX,
			user: "0:0",
			// -h: a link in a volume is never followed
			command: ["chown", "-R", "-h", owner, ...paths],
			volumes: mine.map((volume, i) => `${volume}:${paths[i]}`),
			network_mode: "none",
			restart: "no",
			labels: { [ONESHOT_LABEL]: "true" },
		};
		const before = service.depends_on;
		service.depends_on = {
			...(Array.isArray(before)
				? Object.fromEntries(
						before.map((d) => [String(d), { condition: "service_started" }]),
					)
				: isObj(before)
					? before
					: {}),
			[oneShot]: { condition: "service_completed_successfully" },
		};
	}
	return compose;
}
