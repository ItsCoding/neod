import { describe, expect, test } from "vitest";
import { iconLabelOf } from "../desktop/icon-label.js";
import { plannedBinds } from "../disk/owners.js";
import { composeRefs } from "./compose-refs.js";
import { composeTextBindSources } from "./files-set.js";

// An app of the catalog becomes the compose file of a stack, which neo reads in several places on its own. A large map
// in it must not hold the panel: the YAML library's duplicate-key check is quadratic (Compose refuses duplicates itself).

const map = Array.from({ length: 16_000 }, (_, i) => `      K${i}: v`);
const text = `services:\n  web:\n    image: a\n    volumes: ["/srv/x:/x"]\n    environment:\n${map.join("\n")}\n`;

describe("a compose file with a very large map", () => {
	test.each([
		["the desktop's icon", () => iconLabelOf(text, "web")],
		["the disk scan", () => plannedBinds(text, "/srv/stacks/a")],
		["the backup's binds", () => composeTextBindSources(text, "/srv/stacks/a")],
		[
			"the deploy's outside references",
			() =>
				composeRefs({
					composeFile: "/srv/stacks/a/compose.yaml",
					base: "/srv/stacks/a",
					projectDir: "/srv/stacks/a",
					read: () => text,
					refusal: () => null,
				}),
		],
	])("is read in linear time: %s", { timeout: 60_000 }, (_, read) => {
		const start = performance.now();
		read();
		expect(performance.now() - start).toBeLessThan(2500);
	});
});
