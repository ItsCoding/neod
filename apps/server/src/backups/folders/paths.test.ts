import { excludesFor, isDeniedHostPath } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { REFUSED_HOST_PATHS } from "../../stacks/risk.js";
import { hostFolderDenied } from "./paths.js";

afterEach(() => vi.unstubAllEnvs());

describe("what a host folder may never hold (final review I1)", () => {
	// The two lists were written apart and drifted: the compose analysis refused neo's gateway folders, a host folder item did not.
	test("every refused place of neod or of the host below /var/lib, /etc/neo, /opt/neo, /srv/neo-state is denied for host folders too", () => {
		const own = REFUSED_HOST_PATHS.filter((entry) =>
			["/var/lib/", "/etc/neo", "/opt/neo", "/srv/neo-state"].some(
				(root) => entry === root || entry.startsWith(root),
			),
		);
		expect(own).toContain("/var/lib/neo-gateway");
		expect(own).toContain("/var/lib/neo-caddy");
		for (const entry of own) {
			expect(isDeniedHostPath(entry), entry).toBe(true);
			expect(isDeniedHostPath(`${entry}/x/y`), entry).toBe(true);
			// a backup of /var/lib itself leaves it out
			if (entry.startsWith("/var/lib/"))
				expect(excludesFor("/var/lib"), entry).toContain(entry);
		}
	});

	test("hostFolderDenied is the share plus neod's folders that the fixed list does not cover", () => {
		vi.stubEnv("NEO_JOBS_DIR", "/var/lib/neo/jobs");
		vi.stubEnv("NEO_RESTORED_DIR", "/data/neo-restored");
		vi.stubEnv("NEO_MIRROR_DIR", "/data/neo-mirror");
		expect(hostFolderDenied(null)).toEqual(
			expect.arrayContaining(["/data/neo-restored", "/data/neo-mirror"]),
		);
		expect(hostFolderDenied(null)).not.toContain("/var/lib/neo/jobs");
		expect(hostFolderDenied("/mnt/neo/nas")[0]).toBe("/mnt/neo/nas");
		expect(hostFolderDenied(null)).not.toContain("/mnt/neo/nas");
	});
});
