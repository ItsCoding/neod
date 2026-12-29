import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
	buildGraph,
	findCycle,
	parseUnit,
	readUnitBundle,
	readUnitDir,
	type UnitTexts,
	values,
} from "../../../../tests/support/unit-graph.js";
import { renderDataUnit, renderOpenUnit } from "../helper/data-disk-units.js";
import {
	CONTAINERD_DROP_IN,
	DOCKER_DROP_INS,
	deviceOf,
	renderDropIn,
	renderStoreUnit,
} from "../helper/docker-store-units.js";
import { parseUnitList } from "./config.js";

// The ordering graph of the units of the state lock, as it is after install stage 89: every unit of units.list has the drop-in
// 50-neo-state.conf (After=neo-state-binds.service), the non-ondemand ones are wanted by neo-unlocked.target and no longer by
// sockets.target / multi-user.target. The model is tests/support/unit-graph.ts. A cycle there is systemd's "Found ordering
// cycle": it deletes an arbitrary job, at every shutdown and at any locked boot that pulls a listed unit (review 1, C1).

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const INSTALL = join(REPO, "install");
const BUNDLE = join(REPO, "tests/support/unit-graph-fixtures/debian.units");

const unitList = parseUnitList(
	readFileSync(join(INSTALL, "state-lock/units.list"), "utf8"),
);
const dropin = readFileSync(join(INSTALL, "state-lock/dropin.conf"), "utf8");

/** Everything on the host: Debian's units, neo's own, the drop-ins, and what the wiring does. */
function wiredHost(
	patch: (units: UnitTexts) => void = () => {},
	extraWants: string[] = [],
): UnitTexts {
	const units: UnitTexts = readUnitBundle(BUNDLE);
	readUnitDir(join(INSTALL, "units"), units);
	patch(units);
	const wanted: string[] = [...extraWants];
	for (const { unit, onDemand } of unitList) {
		const text = units.get(unit);
		if (text === undefined) continue;
		// the drop-in is appended: it is a [Unit] section, so it adds to the unit's own
		let next = `${text}\n${dropin}`;
		if (!onDemand) {
			// disabled: the [Install] section no longer pulls it into multi-user.target / sockets.target
			next = next.replace(/\[Install\][^[]*/g, "");
			wanted.push(unit);
		}
		units.set(unit, next);
	}
	const target = units.get("neo-unlocked.target") ?? "";
	units.set("neo-unlocked.target", `${target}\nWants=${wanted.join(" ")}\n`);
	return units;
}

describe("the unit graph tool", () => {
	test("finds a cycle and names it", () => {
		const g = buildGraph(
			new Map([
				["a.service", "[Unit]\nDefaultDependencies=no\nAfter=b.service\n"],
				["b.service", "[Unit]\nDefaultDependencies=no\nAfter=c.service\n"],
				["c.service", "[Unit]\nDefaultDependencies=no\nAfter=a.service\n"],
			]),
		);
		expect(findCycle(g)).toBe(
			"a.service -> b.service -> c.service -> a.service",
		);
	});

	test("an acyclic graph passes; Before= is After= the other way round", () => {
		const g = buildGraph(
			new Map([
				["a.service", "[Unit]\nDefaultDependencies=no\nAfter=b.service\n"],
				["b.service", "[Unit]\nDefaultDependencies=no\nBefore=c.service\n"],
				["c.service", "[Unit]\nDefaultDependencies=no\nAfter=a.service\n"],
			]),
		);
		expect(findCycle(g)).toBeNull();
	});

	test("a target is not put after a unit it is explicitly before, nor after one without default dependencies (systemd's rule)", () => {
		const g = buildGraph(
			new Map([
				// nfs-client.target: Before= and Wants= remote-fs-pre.target
				["a.target", "[Unit]\nBefore=b.target\nWants=b.target c.service\n"],
				["b.target", "[Unit]\n"],
				["c.service", "[Unit]\nDefaultDependencies=no\n"],
				["d.target", "[Unit]\nWants=e.service\n"],
				["e.service", "[Unit]\n"],
			]),
		);
		expect(findCycle(g)).toBeNull();
		expect(g.after.get("a.target")?.has("c.service")).toBe(false);
		expect(g.after.get("d.target")?.has("e.service")).toBe(true);
	});

	// Debian's libvirt sockets name their service and carry no Before= line of their own
	test("a socket is before the service it names with Service=, also without default dependencies", () => {
		const units: UnitTexts = new Map([
			[
				"x-ro.socket",
				"[Unit]\nDefaultDependencies=no\n[Socket]\nService=x.service\n",
			],
			["x.service", "[Unit]\n"],
		]);
		expect(buildGraph(units).after.get("x.service")?.has("x-ro.socket")).toBe(
			true,
		);
	});

	test("default dependencies are modelled: a socket is before sockets.target, which basic.target waits for", () => {
		const units: UnitTexts = readUnitBundle(BUNDLE);
		units.set("x.socket", "[Unit]\nAfter=y.service\n");
		units.set("y.service", "[Unit]\n"); // default dependencies: after basic.target
		expect(findCycle(buildGraph(units))).toBe(
			"basic.target -> sockets.target -> x.socket -> y.service -> basic.target",
		);
	});
});

describe("the state lock units: the After graph has no cycle", () => {
	test("units.list names units that exist (neod's own in install/units, Debian's in the fixture)", () => {
		const units = wiredHost();
		for (const { unit } of unitList) expect(units.has(unit), unit).toBe(true);
	});

	test("the wired host (stage 89) has no ordering cycle", () => {
		expect(findCycle(buildGraph(wiredHost()))).toBeNull();
	});

	test("the state units need nothing from basic.target or sockets.target", () => {
		const g = buildGraph(wiredHost());
		for (const name of ["neo-state-mount.service", "neo-state-binds.service"]) {
			const after = g.after.get(name) ?? new Set();
			expect(after.has("basic.target"), name).toBe(false);
			expect(after.has("sockets.target"), name).toBe(false);
		}
		// and they are stopped before the file systems are unmounted and the system goes down
		expect(g.after.get("umount.target")?.has("neo-state-binds.service")).toBe(
			true,
		);
		expect(g.after.get("shutdown.target")?.has("neo-state-mount.service")).toBe(
			true,
		);
	});

	test("every listed socket and service is after neo-state-binds, which is after the mount", () => {
		const g = buildGraph(wiredHost());
		for (const { unit } of unitList)
			expect(g.after.get(unit)?.has("neo-state-binds.service"), unit).toBe(
				true,
			);
		expect(
			g.after.get("neo-state-binds.service")?.has("neo-state-mount.service"),
		).toBe(true);
	});

	test("the test would catch the old units (default dependencies on the state units)", () => {
		const g = buildGraph(
			wiredHost((units) => {
				for (const n of ["neo-state-mount.service", "neo-state-binds.service"])
					units.set(
						n,
						(units.get(n) ?? "").replace(
							/^DefaultDependencies=no$/m,
							"DefaultDependencies=yes",
						),
					);
			}),
		);
		const cycle = findCycle(g);
		expect(cycle).not.toBeNull();
		expect(cycle).toContain("sockets.target");
		expect(cycle).toContain("neo-state-binds.service");
	});

	// Targets count too (nfs-client.target wants the static rpc-statd-notify.service; review 3, P1); neo-unlocked.target is the one
	// unit that is meant to. An `ondemand` unit keeps its [Install] section, so the unit it names there pulls it in as well, except
	// multi-user.target: when Debian has the unit enabled there (rpcbind.service, virtlogd.service), the wiring takes the link out
	// (rewire.sh, E3b bug 6; proven by the stage tests and by verify's stray-dependents check on the host).
	test("no unit outside units.list wants or requires a listed one (libvirt-guests pulled libvirtd in at every locked boot; review I6, review 3 P1)", () => {
		const listed = new Set(unitList.map((u) => u.unit));
		const all = wiredHost();
		const offenders: string[] = [];
		for (const [name, text] of all) {
			if (listed.has(name) || name === "neo-unlocked.target") continue;
			const p = parseUnit(text);
			for (const dep of [
				...values(p, "Unit", "Wants"),
				...values(p, "Unit", "Requires"),
				...values(p, "Unit", "BindsTo"),
			])
				if (listed.has(dep)) offenders.push(`${name} -> ${dep}`);
		}
		for (const { unit, onDemand } of unitList) {
			if (!onDemand) continue;
			const p = parseUnit(all.get(unit) ?? "");
			for (const t of [
				...values(p, "Install", "WantedBy"),
				...values(p, "Install", "RequiredBy"),
			])
				if (!listed.has(t) && t !== "multi-user.target")
					offenders.push(`${t} -> ${unit} ([Install])`);
		}
		expect(offenders).toEqual([]);
	});

	test("units.list names Debian's libvirt-guests and the logrotate timer, which Debian enables (review I4, I6)", () => {
		const names = unitList.map((u) => u.unit);
		for (const n of [
			"libvirt-guests.service",
			"logrotate.timer",
			"logrotate.service",
		])
			expect(names, n).toContain(n);
	});

	// The units that Debian enables and that read or write a bound path (review N3, m4, m5): when one is missing from the list,
	// the drop-in is missing and it either starts on the root at a locked boot or pulls the binds in at every locked boot.
	test("units.list names the libvirt admin sockets and log/lock daemons, the NFS status units and the apt timers (review N3, m4, m5)", () => {
		const flags = new Map(unitList.map((u) => [u.unit, u.onDemand]));
		const wanted = [
			"virtlogd-admin.socket",
			"virtlockd-admin.socket",
			"rpc-statd-notify.service",
			// E3b review 14, m7: it listens on 0.0.0.0:111 and is held back until the unlock
			"rpcbind.socket",
			"nfs-client.target",
			"apt-daily.timer",
			"apt-daily-upgrade.timer",
			// review 3, p6: it runs from boot and writes /var/log/unattended-upgrades
			"unattended-upgrades.service",
		];
		const onDemand = [
			"virtlogd.service",
			"virtlockd.service",
			"rpc-statd.service",
			"rpcbind.service",
			"nfs-blkmap.service",
			"apt-daily.service",
			"apt-daily-upgrade.service",
		];
		for (const n of wanted) expect(flags.get(n), n).toBe(false);
		for (const n of onDemand) expect(flags.get(n), n).toBe(true);
	});

	test("the Debian fixture has every Debian unit of units.list, so the stray test and the cycle test see them (review N3, m12)", () => {
		const bundle = readUnitBundle(BUNDLE);
		const files = new Set(readdirSync(join(INSTALL, "units")));
		const missing = unitList
			.map((u) => u.unit)
			.filter((n) => !files.has(n) && !bundle.has(n));
		expect(missing).toEqual([]);
		// and the units that the model of the shutdown and boot order needs next to them
		for (const n of ["systemd-journal-flush.service", "ssh.service"])
			expect(bundle.has(n), n).toBe(true);
	});
});

describe("the locked-mode DNS units in the graph (review I5)", () => {
	test("the real DNS unit starts after the locked one; no unit Conflicts with a listed unit (review N1); no cycle", () => {
		const units = wiredHost();
		const g = buildGraph(units);
		// Conflicts= acts when the transaction is built: it would stop the locked resolver when the unlock starts, long before
		// the volume is open. The handover is ExecStartPre= of the real unit (dns-handover-*.conf), so no neo unit conflicts with one.
		const listed = new Set(unitList.map((u) => u.unit));
		const conflicting: string[] = [];
		// Conflicts=umount.target / shutdown.target only stops a unit at shutdown (rpc-statd.service has it upstream)
		const SHUTDOWN = new Set(["umount.target", "shutdown.target"]);
		// Debian's libvirtd.service says it of Xen's unit, which this host does not have: it never stops anything
		const ABSENT = "libvirtd.service -> xendomains.service";
		for (const [name, text] of units) {
			for (const c of values(parseUnit(text), "Unit", "Conflicts"))
				if (!SHUTDOWN.has(c) && (listed.has(c) || listed.has(name)))
					conflicting.push(`${name} -> ${c}`);
		}
		expect(units.has("xendomains.service")).toBe(false);
		expect(conflicting.filter((pair) => pair !== ABSENT)).toEqual([]);
		for (const [locked, real] of [
			["neo-dns-locked-lan.service", "neo-dns-lan.service"],
			["neo-dns-locked-ts.service", "neo-dns-ts.service"],
		] as const) {
			expect(g.after.get(real)?.has(locked), real).toBe(true);
			// the locked unit is pulled in by the locked target only, and is not one of the units that wait for the binds
			expect(g.after.get("neo-locked.target")?.has(locked), locked).toBe(true);
			expect(
				g.after.get(locked)?.has("neo-state-binds.service") ?? false,
				locked,
			).toBe(false);
			expect(
				g.after.get("neo-unlocked.target")?.has(locked) ?? false,
				locked,
			).toBe(false);
		}
		expect(findCycle(g)).toBeNull();
	});
});

describe("Docker's images on a data disk (helper/docker-store-units.ts)", () => {
	const ID = "0f0e0d0c-1111-2222-3333-444455556666";
	const withStore =
		(volume: string | null) =>
		(units: UnitTexts): void => {
			units.set(
				"srv-disks-disk1.mount",
				renderDataUnit(
					"disk1",
					{ uuid: ID, volume, fsType: "ext4", removable: false },
					"/srv/disks",
				),
			);
			if (volume)
				units.set(
					"neo-data-disk-open@disk1.service",
					renderOpenUnit("disk1", volume),
				);
			units.set(
				"neo-docker-store.service",
				renderStoreUnit(
					"disk1",
					deviceOf("disk1", { uuid: ID, volume } as never),
				),
			);
			for (const name of [CONTAINERD_DROP_IN, ...DOCKER_DROP_INS]) {
				const unit = name.split(".d/")[0] as string;
				units.set(unit, `${units.get(unit)}\n${renderDropIn(name)}`);
			}
		};
	const hosts: [string, UnitTexts][] = [null, ID].flatMap((volume) => {
		const plain = readUnitBundle(BUNDLE);
		withStore(volume)(plain);
		const disk = volume ? "encrypted disk" : "plain disk";
		return [
			[`plain system, ${disk}`, plain],
			[`state lock, ${disk}`, wiredHost(withStore(volume))],
		] as [string, UnitTexts][];
	});

	test.each(hosts)(
		"%s: no cycle, and the order is disk, store, containerd, Docker",
		(_, units) => {
			const g = buildGraph(units);
			expect(findCycle(g)).toBeNull();
			const after = (a: string, b: string) =>
				expect(g.after.get(a)?.has(b), `${a} after ${b}`).toBe(true);
			after("neo-docker-store.service", "srv-disks-disk1.mount");
			after("neo-docker-store.service", "neo-state-binds.service");
			for (const unit of [
				"containerd.service",
				"docker.service",
				"docker.socket",
			])
				after(unit, "neo-docker-store.service");
			after("umount.target", "neo-docker-store.service");
		},
	);

	test("only Docker's own units need it: a missing disk stops nothing else", () => {
		for (const [, units] of hosts)
			for (const [name, text] of units) {
				const p = parseUnit(text);
				const needs = ["Requires", "BindsTo", "Wants", "Requisite"].some(
					(key) => values(p, "Unit", key).includes("neo-docker-store.service"),
				);
				expect(needs, name).toBe(
					["containerd.service", "docker.service", "docker.socket"].includes(
						name,
					),
				);
			}
	});
});
