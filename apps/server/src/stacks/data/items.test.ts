import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel } from "@neo/host";
import { stackDataId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NeoMount } from "../override.js";
import { type DataSource, dataOf, lookAtFolder, WHY } from "./items.js";

// What of an app counts as its data. The model is as Compose resolves it: whole paths, long mounts.

let dir = "";
let outside = "";
beforeEach(() => {
	const base = mkdtempSync(join(tmpdir(), "neo-data-items-"));
	dir = join(base, "demo");
	outside = join(base, "outside");
	for (const folder of [dir, outside, join(dir, "data"), join(dir, "conf")])
		mkdirSync(folder);
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

const from = (over: Partial<DataSource> = {}): DataSource => ({
	projectDir: dir,
	baseDir: dir,
	git: false,
	mounts: [],
	...over,
});
const volume = (source: string | undefined, target = "/data", more = {}) => ({
	type: "volume",
	...(source === undefined ? {} : { source }),
	target,
	...more,
});
const bind = (source: string, target = "/data", more = {}) => ({
	type: "bind",
	source,
	target,
	...more,
});
const model = (
	volumes: unknown[],
	top: Record<string, unknown> = {},
	service: Record<string, unknown> = {},
): ComposeModel => ({
	name: "demo",
	services: { web: { image: "busybox", ...service, volumes } },
	volumes: top,
});
const names = (found: ReturnType<typeof dataOf>) =>
	found.pieces.map((p) => `${p.kind}:${p.key}`);
const why = (found: ReturnType<typeof dataOf>) =>
	Object.fromEntries(found.fixed.map((f) => [f.name, f.reason]));

describe("volumes", () => {
	it("a named volume Docker keeps itself is data, by the name Docker has for it", () => {
		const found = dataOf(
			model([volume("db"), volume("own", "/own"), volume("bare", "/bare")], {
				db: { name: "demo_db" },
				own: { name: "my-volume", driver: "local" },
				bare: null,
			}),
			from(),
		);
		expect(names(found)).toEqual(["volume:db", "volume:own", "volume:bare"]);
		expect(found.pieces.map((p) => p.volume)).toEqual([
			"demo_db",
			"my-volume",
			"demo_bare",
		]);
		expect(found.fixed).toEqual([]);
	});

	it.each([
		["external", { external: true, name: "shared" }, WHY.external],
		["another driver", { driver: "rclone" }, WHY.driver],
		["a share", { driver_opts: { type: "nfs", device: ":/x" } }, WHY.options],
		[
			"a bind of its own",
			{
				driver_opts: { type: "none", o: "bind", device: "/srv/disks/disk1/x" },
			},
			WHY.options,
		],
	])("%s stays, with the reason", (_what, def, reason) => {
		const found = dataOf(model([volume("v")], { v: def }), from());
		expect(names(found)).toEqual([]);
		expect(why(found)).toEqual({ v: reason });
	});

	it("one without a name stays; two names of one volume stay", () => {
		const found = dataOf(
			model([volume(undefined), volume("a", "/a"), volume("b", "/b")], {
				a: { name: "same" },
				b: { name: "same" },
			}),
			from(),
		);
		expect(names(found)).toEqual([]);
		expect(why(found)).toEqual({
			"web: /data": WHY.unnamed,
			a: WHY.twice,
			b: WHY.twice,
		});
	});

	it("one volume of two services is one piece with both places", () => {
		const m = model([volume("db")], { db: { name: "demo_db" } });
		m.services.job = { volumes: [volume("db", "/in", { read_only: true })] };
		expect(dataOf(m, from()).pieces[0]?.uses).toEqual([
			{ service: "web", target: "/data", readOnly: false },
			{ service: "job", target: "/in", readOnly: true },
		]);
	});

	it("volumes and shares added in the panel count as well", () => {
		const mount = (kind: NeoMount["kind"], source: string): NeoMount => ({
			service: "web",
			kind,
			source,
			target: `/${kind}`,
			readOnly: false,
		});
		const found = dataOf(
			model([]),
			from({
				mounts: [
					mount("volume", "added"),
					mount("nfs-volume", "films"),
					mount("nas", "/mnt/neo/nas/music"),
					mount("bind", "/srv/data/x"),
				],
			}),
		);
		expect(found.pieces).toMatchObject([
			{ kind: "volume", key: "added", volume: "demo_added" },
		]);
		expect(why(found)).toEqual({
			films: WHY.share,
			"/mnt/neo/nas/music": WHY.share,
			"/srv/data/x": WHY.yours,
		});
	});
});

describe("folders", () => {
	it("a folder inside the stack's own is data, also one Docker has not made yet", () => {
		const found = dataOf(
			model([
				bind(join(dir, "data"), "/data", { bind: { create_host_path: true } }),
				bind(`${dir}/later/`, "/later", { read_only: true }),
			]),
			from(),
		);
		expect(found.pieces).toMatchObject([
			{ kind: "folder", key: "data", source: join(dir, "data") },
			{ kind: "folder", key: "later", uses: [{ readOnly: true }] },
		]);
	});

	it("what is not a plain folder of the stack stays, with the reason", () => {
		writeFileSync(join(dir, ".env"), "SECRET=1");
		symlinkSync(outside, join(dir, "link"));
		const found = dataOf(
			model([
				bind(dir, "/all"),
				bind(join(dir, ".env"), "/env"),
				bind(join(dir, "link"), "/link"),
				bind(join(dir, "link", "deeper"), "/deeper"),
				bind(join(dir, "conf"), "/conf", { bind: { propagation: "shared" } }),
				bind("/srv/data", "/own"),
				bind("/mnt/neo/nas/x", "/nas"),
				bind("/etc/localtime", "/etc/localtime"),
				bind("/var/run/docker.sock", "/sock"),
			]),
			from(),
		);
		expect(names(found)).toEqual([]);
		expect(why(found)).toEqual({
			".": WHY.whole,
			"./.env": WHY.file,
			"./link": WHY.link,
			"./link/deeper": WHY.link,
			"./conf": WHY.mountOptions,
			"/srv/data": WHY.yours,
			"/mnt/neo/nas/x": WHY.share,
		});
	});

	it("one folder inside another stays, both of them", () => {
		const found = dataOf(
			model([
				bind(join(dir, "data"), "/a"),
				bind(join(dir, "data", "in"), "/b"),
			]),
			from(),
		);
		expect(why(found)).toEqual({
			"./data": WHY.nested,
			"./data/in": WHY.nested,
		});
	});

	it("a folder of an app that also has its whole folder stays: that would still show the old copy", () => {
		const found = dataOf(
			model([bind(dir, "/app"), bind(join(dir, "data"), "/data")]),
			from(),
		);
		expect(names(found)).toEqual([]);
		expect(why(found)["./data"]).toBe(WHY.nested);
	});

	it.skipIf(process.getuid?.() === 0)(
		"a folder neod may not look at is not taken for one that is missing",
		() => {
			const inner = join(dir, "data", "in");
			mkdirSync(inner);
			chmodSync(join(dir, "data"), 0o000);
			try {
				expect(lookAtFolder(inner)).toBe("closed");
				expect(why(dataOf(model([bind(inner)]), from()))).toEqual({
					"./data/in": WHY.closed,
				});
				// where neod has put it already, how the old place looks does not matter
				const placed = new Set([stackDataId("folder", "data/in")]);
				expect(names(dataOf(model([bind(inner)]), from({ placed })))).toEqual([
					"folder:data/in",
				]);
			} finally {
				chmodSync(join(dir, "data"), 0o755);
			}
			expect(lookAtFolder(join(dir, "nothing"))).toBe("missing");
		},
	);

	it("a folder the compose file reads itself stays (a build, a secret)", () => {
		const m = model(
			[bind(join(dir, "data"), "/a"), bind(join(dir, "conf"), "/b")],
			{},
			{ build: { context: join(dir, "data") } },
		);
		m.secrets = { key: { file: join(dir, "conf", "key.txt") } };
		expect(why(dataOf(m, from()))).toEqual({
			"./data": WHY.read,
			"./conf": WHY.read,
		});
	});

	it.each([
		["the owner's folder", false, WHY.yours],
		["a git checkout", true, WHY.git],
	])("%s: its folders stay, its volumes can go", (_what, git, reason) => {
		const found = dataOf(
			model([bind(join(dir, "data"), "/a"), volume("db", "/b")]),
			from({ projectDir: null, git }),
		);
		expect(names(found)).toEqual(["volume:db"]);
		expect(why(found)).toEqual({ "./data": reason });
	});
});
