import type { ProcessUse } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	ALL,
	CADDY,
	FILEBROWSER,
	IMMICH,
	JELLYFIN,
	KB,
	KERNEL,
	MB,
	ML,
	NFS,
	PG1,
	PG2,
	PG3,
	postgres,
	proc,
} from "./fixtures";
import {
	buildRows,
	type Filter,
	type ListRow,
	nextOrder,
	type Order,
	type ViewOptions,
} from "./order";

const DISK: Order = { key: "disk", dir: "desc" };
const view = (over: Partial<ViewOptions> = {}): ViewOptions => ({
	query: "",
	filter: "all",
	order: DISK,
	group: false,
	...over,
});
const names = (rows: ListRow[]) => rows.map((r) => r.name);
const build = (over: Partial<ViewOptions> = {}, processes = ALL) =>
	buildRows(processes, view(over)).rows;
const find = (rows: ListRow[], name: string) => {
	const row = rows.find((r) => r.name === name);
	if (!row) throw new Error(`no row ${name}`);
	return row;
};

describe("order", () => {
	it("is by disk use (read and write together) at first, ties by name", () => {
		expect(names(build())).toEqual([
			"immich-server",
			"postgres",
			"python3",
			"postgres",
			"caddy",
			"filebrowser",
			"jellyfin",
			"Kernel",
			"NFS client (kernel)",
			"postgres",
		]);
	});

	it.each<[Order, string]>([
		[{ key: "read", dir: "desc" }, "immich-server"],
		[{ key: "write", dir: "desc" }, "postgres"],
		[{ key: "net", dir: "desc" }, "NFS client (kernel)"],
		[{ key: "cpu", dir: "desc" }, "python3"],
		[{ key: "mem", dir: "desc" }, "python3"],
		[{ key: "name", dir: "asc" }, "caddy"],
	])("%o puts %s first", (order, first) => {
		expect(build({ order })[0]?.name).toBe(first);
	});

	it("turns the direction", () => {
		const rows = build({ order: { key: "cpu", dir: "asc" } });
		expect(rows.at(-1)?.name).toBe("python3");
	});

	it("takes what shows as – (under 500 B) as nothing, so that such rows stay by name", () => {
		const rows = build({ order: { key: "read", dir: "desc" } }, [
			proc({ pid: 1, name: "b", readBps: 400 }),
			proc({ pid: 2, name: "a", readBps: 10 }),
		]);
		expect(names(rows)).toEqual(["a", "b"]);
	});

	it("a click on a header turns the order it already has, else starts with that column", () => {
		expect(nextOrder(DISK, "read")).toEqual({ key: "read", dir: "desc" });
		expect(nextOrder({ key: "read", dir: "desc" }, "read")).toEqual({
			key: "read",
			dir: "asc",
		});
		expect(nextOrder(DISK, "name")).toEqual({ key: "name", dir: "asc" });
	});
});

describe("search", () => {
	it.each([
		["immich_ml", ["python3"]],
		["1000", ["filebrowser", "jellyfin"]],
		["machine-learning", ["python3"]],
		["PHOTOS", ["immich-server", "python3"]],
		["checkpointer", ["postgres"]],
		["no such thing", []],
	])("%s finds %j", (query, expected) => {
		expect(names(build({ query }))).toEqual(expected);
	});
});

describe("filter", () => {
	it.each<[Filter, string[]]>([
		["nas", ["immich-server", "python3", "filebrowser", "jellyfin"]],
		["rw", ["immich-server", "postgres", "python3", "postgres"]],
		[
			"net",
			["immich-server", "python3", "caddy", "jellyfin", "NFS client (kernel)"],
		],
	])("%s", (filter, expected) => {
		expect(names(build({ filter }))).toEqual(expected);
	});

	it("counts an app's network for its processes only when they are grouped", () => {
		const db = [PG1, PG2, PG3];
		expect(build({ filter: "net" }, db)).toEqual([]);
		expect(names(build({ filter: "net", group: true }, db))).toEqual([
			"immich",
		]);
	});
});

describe("a row", () => {
	it("says where the process is", () => {
		const rows = build();
		expect(find(rows, "immich-server").app).toBe("immich › immich-server");
		expect(find(rows, "caddy").app).toBe("neo-caddy");
		expect(find(rows, "Kernel").app).toBe("Kernel");
	});

	it("has a second line: the command, or what a kernel row is", () => {
		const rows = build();
		expect(find(rows, "python3").sub).toBe("python3 -m immich_ml");
		expect(find(rows, "Kernel").sub).toBe("kernel threads");
		expect(find(rows, "NFS client (kernel)").sub).toBe(
			"the connection from this server to the NAS",
		);
		expect([
			find(rows, "Kernel").type,
			find(rows, "NFS client (kernel)").type,
		]).toEqual(["kernel", "nfs"]);
	});

	it("guesses no app for a process neod could not describe", () => {
		const [row] = build({}, [
			proc({ pid: 9, name: "stuck", command: "", user: "" }),
		]);
		expect(row?.app).toBeNull();
	});

	it("shows no network for a process that shares it, and says why", () => {
		const row = find(build({}, [PG1]), "postgres");
		expect(row.net).toBeNull();
		expect(row.netNote).toBe(
			"This process shares its network with 2 others in immich › database. Turn on Group by app to see it.",
		);
		const one = build({}, [postgres(1, "x", { netSharedWith: 1 })])[0];
		expect(one?.netNote).toContain("with 1 other in");
	});

	it("marks TCP only for programs of the host, not for the NFS client", () => {
		expect(find(build(), "caddy").net?.tcpOnly).toBe(true);
		expect(find(build(), "NFS client (kernel)").net?.tcpOnly).toBe(false);
		expect(find(build(), "immich-server").net?.tcpOnly).toBe(false);
	});

	it("counts what is open per share", () => {
		expect(find(build(), "immich-server").nas).toEqual([
			{ share: "photos", count: 12, folders: false },
		]);
		expect(find(build(), "jellyfin").nas).toEqual([
			{ share: "media", count: 1, folders: true },
		]);
	});
});

describe("group by app", () => {
	const rows = build({ group: true });
	const app = (name: string) => find(rows, name);

	it("folds by stack, machine, service, Host and Kernel", () => {
		expect(names(rows)).toEqual([
			"immich",
			"filebrowser",
			"jellyfin",
			"Kernel",
			"neo-caddy",
		]);
		expect(app("immich").sub).toBe("5 processes");
		expect(app("jellyfin").sub).toBe("1 process");
		expect([
			app("immich").app,
			app("neo-caddy").app,
			app("Kernel").app,
		]).toEqual(["Stack", "Service", "Kernel"]);
	});

	it.each<[ProcessUse["app"]["kind"], string]>([
		["vm", "Machine"],
		["container", "Container"],
		["host", "Host"],
	])("says %s apps are a %s", (kind, label) => {
		const [row] = build({ group: true }, [
			proc({ pid: 1, name: "p", app: { kind, name: "x", service: null } }),
		]);
		expect(row?.app).toBe(label);
	});

	it("adds up every column", () => {
		const immich = app("immich");
		expect(immich.cpuPct).toBeCloseTo(114.62);
		expect(immich.rssBytes).toBe(2_107 * MB);
		expect(immich.readBps).toBe(13.38 * MB);
		expect(immich.writeBps).toBe(1.83 * MB);
		expect(immich.nas).toEqual([
			{ share: "photos", count: 13, folders: false },
		]);
	});

	it("counts an app's network once", () => {
		// immich-server 42 kB, machine-learning 3 kB, the database container's 5 kB once
		expect(app("immich").net).toEqual({
			rxBps: 50 * KB,
			txBps: 1.1 * MB + KB + 7 * KB,
			tcpOnly: false,
		});
	});

	it("counts two containers of one service each", () => {
		const [row] = build({ group: true }, [
			postgres(1, "a"),
			postgres(2, "b", {
				net: { rxBps: KB, txBps: KB, basis: "app" },
			}),
		]);
		expect(row?.net).toEqual({ rxBps: 6 * KB, txBps: 8 * KB, tcpOnly: false });
	});

	it("has no network where none is known", () => {
		const [row] = build({ group: true }, [proc({ pid: 1, name: "p" })]);
		expect(row?.net).toBeNull();
	});

	it("keeps the processes of an app in the chosen order", () => {
		expect(app("immich").children.map((c) => c.name)).toEqual([
			"immich-server",
			"postgres",
			"python3",
			"postgres",
			"postgres",
		]);
		const byCpu = build({ group: true, order: { key: "cpu", dir: "desc" } });
		expect(byCpu[0]?.children[0]?.name).toBe("python3");
	});

	it("searches and filters the processes before folding them", () => {
		const nas = build({ group: true, filter: "nas" });
		expect(names(nas)).toEqual(["immich", "filebrowser", "jellyfin"]);
		expect(nas[0]?.sub).toBe("2 processes");
	});

	it("leaves a process neod could not describe on its own", () => {
		const out = build({ group: true }, [
			proc({ pid: 9, name: "stuck", command: "", user: "" }),
			FILEBROWSER,
		]);
		expect(out.find((r) => r.name === "stuck")?.type).toBe("process");
	});

	it("opens no details for the kernel rows", () => {
		const kernel = build({ group: true }, [KERNEL, NFS])[0];
		expect(kernel?.children.map((c) => c.type).sort()).toEqual([
			"kernel",
			"nfs",
		]);
		expect(kernel?.process).toBeNull();
	});
});

it("keeps every row it could show, filtered out or not, for the held order", () => {
	const { rows, all } = buildRows(ALL, view({ query: "immich_ml" }));
	expect(names(rows)).toEqual(["python3"]);
	for (const p of [IMMICH, ML, PG1, JELLYFIN, CADDY])
		expect(all.get(`${p.pid}:${p.startTime}`)?.name).toBe(p.name);
	expect(all.get("kernel")?.name).toBe("Kernel");
	expect(all.get("nfs")?.name).toBe("NFS client (kernel)");
});

it("an app that is filtered keeps the sums of what matches", () => {
	const { all } = buildRows(ALL, view({ group: true, query: "immich_ml" }));
	expect(all.get("g:stack:immich")?.cpuPct).toBe(71.5);
});
