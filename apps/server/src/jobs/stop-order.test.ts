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
// that service is stopped before what they use, as a job unit is (`undoNeeds`).

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

function host() {
	const units = readUnitBundle(
		join(REPO, "tests/support/unit-graph-fixtures/debian.units"),
	);
	return readUnitDir(join(REPO, "install/units"), units);
}

describe("the stop order of neo.service", () => {
	test("has everything a job unit of this server is ordered after", () => {
		const unit = parseUnit(
			readFileSync(join(REPO, "install/units/neo.service"), "utf8"),
		);
		const after = values(unit, "Unit", "After");
		for (const service of undoNeeds({})) expect(after).toContain(service);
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
