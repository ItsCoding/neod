import {
	type ComposeCheck,
	type CreateStackInput,
	SetDirectInput,
} from "@neo/shared";
import { parseDocument } from "yaml";
import {
	isDatabasePort,
	type ServiceTarget,
	serviceTargets,
	targetValue,
} from "@/features/docker/targets";
import { splitTarget, type WizardState } from "@/features/docker/wizard/state";

// The direct port of a new stack on another box: the one port opened on that box's LAN address. It is the only way such
// an app is reached (neod removes the ports a compose file publishes), so it is offered with the stack.

/** What the compose file says of a port it publishes: the port outside, and the address it is kept to (null: any). */
export type FilePort = {
	service: string;
	container: number;
	host: number | null;
	address: string | null;
};

const portOf = (value: unknown): number | null => {
	const n = typeof value === "number" ? value : Number(value || Number.NaN);
	return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
};

/** `${VAR:-8090}` reads as its default; a variable without one stays as it is, and counts as unknown. */
const withDefaults = (text: string) =>
	text.replace(/\$\{[^}:?+-]+:?-([^}]*)\}/g, "$1");

function shortPort(service: string, entry: string): FilePort | null {
	let rest = withDefaults(entry).replace(/\/(tcp|sctp)$/i, "");
	if (/\/udp$/i.test(rest)) return null;
	let address: string | null = null;
	const v6 = /^\[([^\]]*)\]:(.*)$/.exec(rest);
	if (v6) {
		address = v6[1] ?? "";
		rest = v6[2] ?? "";
	}
	const parts = rest.split(":");
	const container = portOf(parts.pop());
	const host = parts.pop();
	if (parts.length > 0) address = parts.join(":");
	return container === null
		? null
		: { service, container, host: portOf(host), address };
}

export function filePorts(text: string): FilePort[] {
	const doc = parseDocument(text, { merge: true });
	if (doc.errors.length > 0) return [];
	let file: { services?: Record<string, { ports?: unknown } | null> } | null;
	try {
		file = doc.toJS() as typeof file;
	} catch {
		return [];
	}
	return Object.entries(file?.services ?? {}).flatMap(([service, body]) =>
		(Array.isArray(body?.ports) ? body.ports : []).flatMap((entry) => {
			if (typeof entry === "number")
				return [{ service, container: entry, host: null, address: null }];
			if (typeof entry === "string") return shortPort(service, entry) ?? [];
			const long = entry as Record<string, unknown> | null;
			const container = portOf(long?.target);
			if (!long || container === null || long.protocol === "udp") return [];
			return {
				service,
				container,
				host: portOf(withDefaults(String(long.published ?? ""))),
				address:
					typeof long.host_ip === "string" ? withDefaults(long.host_ip) : null,
			};
		}),
	);
}

/** Whether the file publishes a port on every address of the computer. */
const open = (p: FilePort) =>
	p.address === null || ["", "0.0.0.0", "::"].includes(p.address);

export type BoxDirect = {
	options: { value: string; label: string }[];
	target: string;
	/** As the field shows it. */
	port: string;
	on: boolean;
	/** Why it is off until the owner turns it on. */
	why: string | null;
	/** What is wrong with the port. */
	error: string | null;
	/** What `create` is sent: null while it is off, or cannot be had. */
	value: NonNullable<CreateStackInput["direct"]> | null;
};

/** The services a port can be opened for: with a network of their own, and a port that speaks TCP. */
function targetsOf(check: ComposeCheck | null): ServiceTarget[] {
	return serviceTargets(
		(check?.services ?? [])
			.filter((s) => !s.networkMode)
			.map((s) => ({
				...s,
				ports: s.ports.filter((p) => p.protocol === "tcp"),
			})),
	);
}

/**
 * The direct port as the wizard holds it. It is on from the start for a port the file publishes to every address; a port
 * the file keeps to one address, or only exposes to the other containers, is opened only when the owner says so, and so
 * is a database's port, which is also not the one proposed while the file has another.
 */
export function boxDirect(
	s: WizardState,
	check: ComposeCheck | null,
	/** The direct ports the other stacks of that box have. */
	taken: readonly { name: string; directPort: string | null }[],
): BoxDirect {
	const targets = targetsOf(check);
	const published = filePorts(s.src === "inline" ? s.text : "");
	const entries = (t: ServiceTarget) =>
		published.filter((p) => p.service === t.service && p.container === t.port);
	const isDatabase = (t: ServiceTarget) =>
		isDatabasePort(t, check?.services ?? []);
	const others = targets.filter((t) => !isDatabase(t));
	const target =
		targets.find((t) => targetValue(t) === s.direct.target) ??
		others.find((t) => entries(t).some(open)) ??
		others.find((t) => entries(t).length > 0) ??
		others[0] ??
		targets[0];
	const mine = target ? entries(target) : [];
	const openly = mine.find(open);
	const database = target !== undefined && isDatabase(target);
	const on =
		target !== undefined &&
		(s.direct.on ?? (openly !== undefined && !database));
	const stated = (openly ?? mine[0])?.host ?? null;
	const inside = target?.port ?? 0;
	const proposed =
		stated !== null && stated >= 1024
			? stated
			: inside === 0 || inside >= 1024
				? inside
				: 8000 + inside;
	const port = s.direct.port ?? (proposed ? String(proposed) : "");
	const number = SetDirectInput.shape.hostPort.safeParse(
		/^\d+$/.test(port) ? Number(port) : Number.NaN,
	);
	const clash = taken.find((x) => x.directPort === port);
	const error = !number.success
		? "Use a port from 1024 to 65535."
		: clash
			? `Port ${port} is already the direct port of ${clash.name}.`
			: null;
	const picked = target ? splitTarget(targetValue(target)) : null;
	return {
		options: targets.map((t) => ({
			value: targetValue(t),
			label: `${t.service} : ${t.port}`,
		})),
		target: target ? targetValue(target) : "",
		port,
		on,
		why: !target
			? null
			: database
				? `Port ${target.port} is a database's: it is opened only when you turn this on.`
				: openly !== undefined
					? null
					: mine[0]
						? `The file keeps port ${target.port} to one address (${mine[0].address}).`
						: "The file does not publish this port.",
		error: target ? error : null,
		value:
			on && picked && number.success && !clash
				? {
						service: picked.service,
						containerPort: picked.port,
						hostPort: number.data,
					}
				: null,
	};
}
