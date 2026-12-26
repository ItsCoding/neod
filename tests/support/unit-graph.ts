import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A small model of systemd's ordering graph, enough to find an ordering cycle in neo's units without systemd-analyze (which is not
// on the Mac that runs the tests). It reads unit files, adds the dependencies systemd adds by itself for DefaultDependencies=yes,
// and looks for a cycle in the After= relation (Before= is After= the other way round). It is a model, not systemd: the E3 QEMU
// runs check the real thing (`systemd-analyze verify`, `journalctl | grep "ordering cycle"`).
//
// What is modelled (systemd.service(5), systemd.socket(5), systemd.target(5), systemd.special(7)):
//   - After=, Before= (with drop-in text appended, an empty assignment resets the list)
//   - service, DefaultDependencies=yes: After=sysinit.target basic.target, Before=shutdown.target
//   - socket and timer, DefaultDependencies=yes: After=sysinit.target, Before=sockets.target (timers.target) shutdown.target
//   - socket: Before= the service its `Service=` names, else the one of the same name
//   - target: After= every unit it Wants=/Requires= or that is WantedBy=/RequiredBy= it (systemd's implicit target ordering), unless
//     either has DefaultDependencies=no or the target is already Before= that unit
// Units that have no file here are leaves (no dependencies of their own).

export interface Parsed {
	/** section -> assignments in order (a key may repeat). */
	sections: Map<string, [string, string][]>;
}

export function parseUnit(text: string): Parsed {
	const sections = new Map<string, [string, string][]>();
	let current = "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
		const sec = /^\[(.+)\]$/.exec(line);
		if (sec) {
			current = sec[1] as string;
			if (!sections.has(current)) sections.set(current, []);
			continue;
		}
		const eq = line.indexOf("=");
		if (eq < 1 || current === "") continue;
		sections.get(current)?.push([line.slice(0, eq), line.slice(eq + 1).trim()]);
	}
	return { sections };
}

/** The space separated values of a key: an empty assignment resets what came before, as in systemd. */
export function values(p: Parsed, section: string, key: string): string[] {
	let out: string[] = [];
	for (const [k, v] of p.sections.get(section) ?? []) {
		if (k !== key) continue;
		if (v === "") out = [];
		else out.push(...v.split(/\s+/));
	}
	return out;
}

export function lastValue(
	p: Parsed,
	section: string,
	key: string,
): string | undefined {
	let out: string | undefined;
	for (const [k, v] of p.sections.get(section) ?? []) if (k === key) out = v;
	return out;
}

export type UnitTexts = Map<string, string>;

/** Every unit file in a folder (`name` -> text). */
export function readUnitDir(
	dir: string,
	into: UnitTexts = new Map(),
): UnitTexts {
	for (const name of readdirSync(dir)) {
		if (
			/\.(service|socket|target|timer|path|mount|automount|device)$/.test(name)
		)
			into.set(name, readFileSync(join(dir, name), "utf8"));
	}
	return into;
}

/** A file of several units, one per `=== <name>` line (tests/support/unit-graph-fixtures/debian.units). */
export function readUnitBundle(
	path: string,
	into: UnitTexts = new Map(),
): UnitTexts {
	let name = "";
	let lines: string[] = [];
	const flush = () => {
		if (name !== "") into.set(name, lines.join("\n"));
	};
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const m = /^=== (\S+)$/.exec(line);
		if (m) {
			flush();
			name = m[1] as string;
			lines = [];
		} else lines.push(line);
	}
	flush();
	return into;
}

const typeOf = (name: string) => name.slice(name.lastIndexOf(".") + 1);

export interface Graph {
	/** unit -> the units it must start after (and stop before). */
	after: Map<string, Set<string>>;
}

function addAfter(g: Graph, a: string, b: string) {
	if (!g.after.has(a)) g.after.set(a, new Set());
	if (!g.after.has(b)) g.after.set(b, new Set());
	g.after.get(a)?.add(b);
}

/** The ordering graph of `units` (texts with their drop-ins already appended). */
export function buildGraph(units: UnitTexts): Graph {
	const g: Graph = { after: new Map() };
	const parsed = new Map<string, Parsed>();
	for (const [name, text] of units) parsed.set(name, parseUnit(text));
	for (const [name, p] of parsed) {
		if (!g.after.has(name)) g.after.set(name, new Set());
		for (const b of values(p, "Unit", "After")) addAfter(g, name, b);
		for (const b of values(p, "Unit", "Before")) addAfter(g, b, name);
		const type = typeOf(name);
		const defaults =
			(lastValue(p, "Unit", "DefaultDependencies") ?? "yes") !== "no";
		if (
			defaults &&
			(type === "service" || type === "socket" || type === "timer")
		) {
			addAfter(g, name, "sysinit.target");
			addAfter(g, "shutdown.target", name);
			if (type === "service") addAfter(g, name, "basic.target");
			if (type === "socket" || type === "timer") {
				// sockets and timers are before their own target, which basic.target waits for
				addAfter(
					g,
					type === "socket" ? "sockets.target" : "timers.target",
					name,
				);
			}
		}
		// an implicit dependency, with or without the default ones
		if (type === "socket") {
			const svc =
				lastValue(p, "Socket", "Service") ??
				name.replace(/\.socket$/, ".service");
			if (parsed.has(svc)) addAfter(g, svc, name);
		}
	}
	// A target is ordered after the units it pulls in; a unit pulls itself into a target with [Install]. As in systemd
	// (unit_add_default_target_dependency): only when the target and the unit both have default dependencies, and never against an
	// ordering that is already there the other way round ("don't create loops": nfs-client.target is Before= the
	// remote-fs-pre.target it Wants=). So this pass runs after every explicit and default edge is in.
	const defaultsOf = (name: string) =>
		(lastValue(
			parsed.get(name) ?? parseUnit(""),
			"Unit",
			"DefaultDependencies",
		) ?? "yes") !== "no";
	const implicit = (target: string, unit: string) => {
		if (typeOf(target) !== "target") return;
		if (!defaultsOf(target) || !defaultsOf(unit)) return;
		if (g.after.get(unit)?.has(target)) return;
		addAfter(g, target, unit);
	};
	for (const [name, p] of parsed) {
		if (typeOf(name) === "target")
			for (const w of [
				...values(p, "Unit", "Wants"),
				...values(p, "Unit", "Requires"),
			])
				implicit(name, w);
		for (const t of [
			...values(p, "Install", "WantedBy"),
			...values(p, "Install", "RequiredBy"),
		])
			implicit(t, name);
	}
	return g;
}

/** A cycle in the After relation as `a -> b -> a`, or null. */
export function findCycle(g: Graph): string | null {
	const state = new Map<string, 1 | 2>();
	const stack: string[] = [];
	const visit = (n: string): string | null => {
		const s = state.get(n);
		if (s === 2) return null;
		if (s === 1) return [...stack.slice(stack.indexOf(n)), n].join(" -> ");
		state.set(n, 1);
		stack.push(n);
		for (const m of [...(g.after.get(n) ?? [])].sort()) {
			const c = visit(m);
			if (c) return c;
		}
		stack.pop();
		state.set(n, 2);
		return null;
	};
	for (const n of [...g.after.keys()].sort()) {
		const c = visit(n);
		if (c) return c;
	}
	return null;
}
