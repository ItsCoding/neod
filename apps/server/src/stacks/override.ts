import { normalize } from "node:path";
import type { ComposeModel } from "@neo/host";
import {
	type ComposeIssue,
	isLocalImageRef,
	ONESHOT_LABEL,
	type RestartPolicy,
	ServiceName,
	StackId,
	StackName,
} from "@neo/shared";
import { Document, isMap, isSeq, type Node, Scalar, YAMLSeq } from "yaml";
import { NAS_ROOT } from "./analyze.js";
import { type PlacedData, placeData } from "./data/override.js";
import { isInside } from "./layout.js";
import { isRefusedPath, realPath } from "./risk.js";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A mount that neo adds to a service (Storage tab, 3.15 and 3.18). */
export interface NeoMount {
	service: string;
	kind: "bind" | "nas" | "volume" | "nfs-volume";
	source: string;
	target: string;
	readOnly: boolean;
}

export interface OverrideInput {
	model: ComposeModel;
	stackId: string;
	stackName: string;
	/** Services that get a fixed address on `neo-proxy` (the gateway's upstreams). */
	published: { service: string }[];
	direct: { service: string; containerPort: number; hostPort: number } | null;
	/** Host ports other stacks use as their direct port. */
	otherDirectPorts?: number[];
	lanIp: string;
	lanAccess: boolean;
	ipFor(service: string): string;
	subnetFor(network: string): string;
	restartPolicy: RestartPolicy;
	limits: Record<string, { cpus: number | null; memoryMiB: number | null }>;
	mounts: NeoMount[];
	/** service -> `repo@sha256:<digest>`; build services are skipped. */
	pins: Record<string, string>;
	/**
	 * The login user's home folder, when it is known. A bind below it is written with `create_host_path: false`: Docker
	 * would make a missing folder for root, in a place that belongs to the login user.
	 */
	home?: string | null;
	/** Where neod has put data of the app (`data/placing.ts`): written last, over everything above. */
	data?: readonly PlacedData[];
}

export const PROXY_NETWORK = "neo-proxy";
const IPV4 =
	/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const PIN = /^[^\s@]+@sha256:[a-f0-9]{64}$/;

const error = (
	code: ComposeIssue["code"],
	service: string | null,
	message: string,
): ComposeIssue => ({ severity: "error", code, service, message, line: null });

/**
 * The generated `override.yaml` (D5, D11, D13). It is built as a YAML document from validated pieces (service names,
 * addresses, numbers, enum values): a user value is only ever a scalar node, so none of it can become structure, and a
 * key that YAML would read as another type (`on`, `null`, `123`) is quoted by the serialiser. The user's own file is
 * never touched; Compose merges this one over it (`!reset` and `!override` need Compose 2.24.4 or newer).
 */
export function buildOverride(input: OverrideInput): {
	yaml: string;
	issues: ComposeIssue[];
} {
	const issues: ComposeIssue[] = [];
	const id = StackId.safeParse(input.stackId);
	const name = StackName.safeParse(input.stackName);
	if (!id.success || !name.success)
		return {
			yaml: "",
			issues: [error("syntax", null, "not a valid stack name or id")],
		};

	const home = input.home ?? null;
	const inHome = (source: string): boolean => {
		if (home === null) return false;
		const path = normalize(source);
		return path !== home && isInside(home, path);
	};
	const services: Record<string, Obj> = {};
	const tagged: {
		path: string[];
		tag: "!reset" | "!override";
		flow?: boolean;
	}[] = [];
	const topNetworks: Record<string, Obj> = {};
	const topVolumes: Record<string, Obj> = {};
	const publishedSet = new Set(input.published.map((p) => p.service));

	for (const [svc, raw] of Object.entries(input.model.services)) {
		if (!ServiceName.safeParse(svc).success) {
			issues.push(
				error("syntax", svc, `${svc.slice(0, 40)} is not a valid service name`),
			);
			continue;
		}
		const service = isObj(raw) ? raw : {};
		const entry: Obj = {};
		services[svc] = entry;
		entry.ports = [];
		tagged.push({
			path: ["services", svc, "ports"],
			tag: "!reset",
			flow: true,
		});
		entry.labels = { "dev.neo.stack": id.data };
		// a local image is built by neo: Docker would read `local/` as a Docker Hub namespace and try to pull it
		if (typeof service.image === "string" && isLocalImageRef(service.image))
			entry.pull_policy = "never";
		// a one-shot must end: the stack's policy would run it again and again
		const once = isObj(service.labels) && ONESHOT_LABEL in service.labels;
		if (input.restartPolicy !== "compose" && !once)
			entry.restart = input.restartPolicy;
		const limit = input.limits[svc];
		if (limit && (limit.cpus !== null || limit.memoryMiB !== null)) {
			const limits: Obj = {};
			if (limit.cpus !== null) limits.cpus = String(limit.cpus);
			if (limit.memoryMiB !== null) limits.memory = `${limit.memoryMiB}M`;
			entry.deploy = { resources: { limits } };
		}
		const pin = input.pins[svc];
		if (pin !== undefined) {
			if (service.build !== undefined) {
				// a build service has no image to pin
			} else if (!PIN.test(pin)) {
				issues.push(
					error(
						"syntax",
						svc,
						`the pinned image ${pin.slice(0, 80)} is not repo@sha256:<digest>`,
					),
				);
			} else entry.image = pin;
		}
	}

	// Published services: a fixed address on neo-proxy, next to the networks they already have.
	for (const svc of publishedSet) {
		const entry = services[svc];
		if (!entry) continue;
		const service = input.model.services[svc] as Obj;
		if (
			typeof service.network_mode === "string" &&
			service.network_mode !== ""
		) {
			issues.push(
				error(
					"network-mode",
					svc,
					`${svc} uses network_mode ${service.network_mode}; publish another service`,
				),
			);
			continue;
		}
		const nets: Obj = {};
		const existing = Array.isArray(service.networks)
			? service.networks.filter((n): n is string => typeof n === "string")
			: isObj(service.networks)
				? Object.keys(service.networks)
				: [];
		if (existing.length === 0 || existing.includes("default"))
			nets.default = {};
		nets[PROXY_NETWORK] = { ipv4_address: input.ipFor(svc) };
		entry.networks = nets;
		topNetworks[PROXY_NETWORK] = { external: true };
	}

	// A direct port: the LAN address only, never 0.0.0.0 and never the Tailscale address (D5).
	if (input.direct) {
		const d = input.direct;
		const entry = services[d.service];
		if (!entry) {
			issues.push(
				error(
					"syntax",
					d.service,
					`the direct port is set on ${d.service}, which is not in the compose file`,
				),
			);
		} else if (!IPV4.test(input.lanIp)) {
			issues.push(
				error(
					"port-conflict",
					d.service,
					"the host's LAN address is not known, so the direct port cannot be opened",
				),
			);
		} else if ((input.otherDirectPorts ?? []).includes(d.hostPort)) {
			issues.push(
				error(
					"port-conflict",
					d.service,
					`the host port ${d.hostPort} is used by another stack`,
				),
			);
		} else if (
			!Number.isInteger(d.hostPort) ||
			d.hostPort < 1024 ||
			d.hostPort > 65535 ||
			!Number.isInteger(d.containerPort) ||
			d.containerPort < 1 ||
			d.containerPort > 65535
		) {
			issues.push(
				error(
					"port-conflict",
					d.service,
					"the direct port is outside 1024 to 65535",
				),
			);
		} else {
			entry.ports = [`${input.lanIp}:${d.hostPort}:${d.containerPort}`];
			const at = tagged.findIndex(
				(t) => t.path.join("/") === `services/${d.service}/ports`,
			);
			if (at !== -1) tagged.splice(at, 1);
			tagged.push({
				path: ["services", d.service, "ports"],
				tag: "!override",
				flow: true,
			});
		}
	}

	// LAN access: every network the project defines gets a subnet of the LAN-allowed pool (the firewall keys on it).
	if (input.lanAccess) {
		const bridge = Object.entries(input.model.services).filter(
			([, s]) => isObj(s) && s.network_mode === "bridge",
		);
		for (const [svc] of bridge)
			issues.push(
				error("network-mode", svc, "LAN access needs compose networks"),
			);
		const nets = isObj(input.model.networks) ? input.model.networks : {};
		const names = new Set(Object.keys(nets));
		names.add("default");
		for (const net of [...names].sort()) {
			const def = nets[net];
			if (isObj(def) && def.external) continue;
			if (net === PROXY_NETWORK) continue;
			topNetworks[net] = {
				ipam: { config: [{ subnet: input.subnetFor(net) }] },
			};
		}
	}

	// Mounts neo adds (long syntax, D13: a NAS bind never creates its folder).
	const volumesOf: Record<string, Obj[]> = {};
	const addVolume = (svc: string, v: Obj) => {
		if (!services[svc]) return;
		const list = volumesOf[svc] ?? [];
		list.push(v);
		volumesOf[svc] = list;
	};
	for (const m of input.mounts) {
		if (!services[m.service]) {
			issues.push(
				error(
					"syntax",
					m.service,
					`the mount ${m.target} is set on ${m.service}, which is not in the compose file`,
				),
			);
			continue;
		}
		if (!m.target.startsWith("/") || /[\0\n\r]/.test(m.target)) {
			issues.push(
				error("syntax", m.service, "a mount target must be an absolute path"),
			);
			continue;
		}
		if (m.kind === "bind" || m.kind === "nas") {
			if (
				!m.source.startsWith("/") ||
				/[\0\n\r]/.test(m.source) ||
				isRefusedPath(m.source) ||
				isRefusedPath(realPath(m.source))
			) {
				issues.push(
					error(
						"refused-path",
						m.service,
						`the mount source ${m.source.slice(0, 80)} is not allowed`,
					),
				);
				continue;
			}
			if (m.kind === "nas" && !m.source.startsWith(`${NAS_ROOT}/`)) {
				issues.push(
					error("nas-path", m.service, `${m.source} is not below ${NAS_ROOT}`),
				);
				continue;
			}
			addVolume(m.service, {
				type: "bind",
				source: m.source,
				target: m.target,
				read_only: m.readOnly,
				bind: { create_host_path: m.kind !== "nas" && !inHome(m.source) },
			});
		} else {
			if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(m.source)) {
				issues.push(error("syntax", m.service, "not a valid volume name"));
				continue;
			}
			addVolume(m.service, {
				type: "volume",
				source: m.source,
				target: m.target,
				read_only: m.readOnly,
			});
			topVolumes[m.source] = m.kind === "nfs-volume" ? { external: true } : {};
		}
	}
	// The user's own binds below the NAS root, and in the login user's home folder, are made safe too: re-stated by target
	// with create_host_path false.
	for (const [svc, raw] of Object.entries(input.model.services)) {
		if (!services[svc] || !isObj(raw) || !Array.isArray(raw.volumes)) continue;
		for (const v of raw.volumes) {
			if (!isObj(v) || v.type !== "bind" || typeof v.source !== "string")
				continue;
			if (
				!(v.source.startsWith(`${NAS_ROOT}/`) || inHome(v.source)) ||
				typeof v.target !== "string"
			)
				continue;
			if (input.mounts.some((m) => m.service === svc && m.target === v.target))
				continue;
			addVolume(svc, {
				type: "bind",
				source: v.source,
				target: v.target,
				read_only: v.read_only === true,
				bind: { create_host_path: false },
			});
		}
	}
	for (const [svc, list] of Object.entries(volumesOf))
		(services[svc] as Obj).volumes = list;

	const doc: Obj = { services };
	if (Object.keys(topNetworks).length > 0) doc.networks = topNetworks;
	if (Object.keys(topVolumes).length > 0) doc.volumes = topVolumes;

	const document = new Document(doc);
	document.commentBefore = ` generated by neo for stack ${name.data} (${id.data}); do not edit; the exact command is in the panel`;
	for (const t of tagged) {
		const node = document.getIn(t.path, true) as Node | undefined;
		if (node && isSeq(node)) {
			node.tag = t.tag;
			if (t.flow) node.flow = true;
			// Port strings are always quoted: `ip:host:container` must stay a string.
			for (const item of node.items)
				if (item instanceof Scalar) item.type = Scalar.QUOTE_DOUBLE;
		}
	}
	// Quote every string value that merely looks like another YAML type (limits such as "1.5", versions, digests).
	quoteNumeric(document.contents);
	const yaml = document.toString({ lineWidth: 0 });
	return { yaml: placeData(yaml, input.data ?? []), issues };
}

function quoteNumeric(node: unknown): void {
	if (isMap(node)) {
		for (const pair of node.items) {
			quoteNumeric(pair.value);
		}
	} else if (isSeq(node) || node instanceof YAMLSeq) {
		for (const item of (node as YAMLSeq).items) quoteNumeric(item);
	} else if (node instanceof Scalar && typeof node.value === "string") {
		if (
			/^[-+]?(\d|\.\d)/.test(node.value) ||
			/^(true|false|null|yes|no|on|off)$/i.test(node.value)
		)
			node.type = Scalar.QUOTE_DOUBLE;
	}
}
