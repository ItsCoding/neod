import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
	buildGraph,
	findCycle,
	parseUnit,
	readUnitBundle,
	readUnitDir,
	values,
} from "../../../../tests/support/unit-graph.js";
import { undoNeeds } from "./kinds/on-box.js";

// A move and the merge of a layer that a backup left behind have no unit of their own: they run inside neo.service. At a shutdown
// that service is stopped before what they use, as a job unit is (`undoNeeds`), with one exception: libvirt-guests.

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
/**
 * libvirt-guests has no limit on its own start (`Type=oneshot`), and it resumes the saved machines at boot: a service ordered
 * after it does not start while one of them hangs. So neo.service is not, and the price is accepted: at a shutdown a merge or a
 * move inside it may be cut while the machines are saved, and is redone at the next start.
 */
const NO_START_LIMIT = "libvirt-guests.service";

function host() {
	const units = readUnitBundle(
		join(REPO, "tests/support/unit-graph-fixtures/debian.units"),
	);
	return readUnitDir(join(REPO, "install/units"), units);
}

const needed = undoNeeds({}).filter((service) => service !== NO_START_LIMIT);

/** Every unit `from` is ordered after, directly or through others: at a shutdown `from` is stopped before each of them. */
function orderedAfter(units: ReturnType<typeof host>, from: string) {
	const graph = buildGraph(units);
	const found = new Set<string>();
	const open = [from];
	while (open.length > 0) {
		for (const unit of graph.after.get(open.pop() as string) ?? []) {
			if (found.has(unit)) continue;
			found.add(unit);
			open.push(unit);
		}
	}
	return found;
}

describe("the stop order of neo.service", () => {
	test("has everything a job unit of this server is ordered after that starts within a limit", () => {
		const unit = parseUnit(
			readFileSync(join(REPO, "install/units/neo.service"), "utf8"),
		);
		const after = values(unit, "Unit", "After");
		expect(needed).toEqual([
			"polkit.service",
			"libvirtd.service",
			"neo-helper.service",
		]);
		for (const service of needed) expect(after).toContain(service);
	});

	test("is stopped before polkit, the helper, libvirt and libvirt's sockets", () => {
		const after = orderedAfter(host(), "neo.service");
		for (const unit of [...needed, "libvirtd.socket", "virtlogd.socket"])
			expect(after).toContain(unit);
	});

	// the panel is what the owner needs when a machine hangs while it is resumed
	test("is never ordered after libvirt-guests, not even through another unit: it would keep the panel away", () => {
		expect(orderedAfter(host(), "neo.service")).not.toContain(NO_START_LIMIT);
	});

	// Debian orders libvirt-guests after libvirt's socket only, not after its service: a job unit has to name both
	test("a job unit of this server is stopped before libvirt-guests and libvirt, and closes no cycle", () => {
		const units = host();
		units.set(
			"neo-job-x.service",
			`[Unit]\nAfter=${undoNeeds({}).join(" ")}\n`,
		);
		const after = orderedAfter(units, "neo-job-x.service");
		for (const unit of [...needed, NO_START_LIMIT])
			expect(after).toContain(unit);
		expect(findCycle(buildGraph(units))).toBeNull();
		expect(orderedAfter(units, NO_START_LIMIT)).not.toContain(
			"libvirtd.service",
		);
	});

	test("closes no ordering cycle", () => {
		expect(findCycle(buildGraph(host()))).toBeNull();
	});

	// After= orders only what is started or stopped anyway: neo.service must not start or need any of them
	test("pulls none of them in", () => {
		const unit = parseUnit(host().get("neo.service") as string);
		for (const key of ["Wants", "Requires", "BindsTo", "Requisite", "PartOf"])
			for (const service of values(unit, "Unit", key))
				expect(undoNeeds({})).not.toContain(service);
	});
});
