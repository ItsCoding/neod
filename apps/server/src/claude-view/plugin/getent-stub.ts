import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * neo-event.sh takes the state folder from the user's passwd entry, not from `$HOME` (a project's settings can set `HOME` for
 * its hooks). The tests give it a home of their own, so they put this `getent` first on PATH: it answers the passwd line of
 * the user with `home` as the home folder. An empty `home` makes it answer nothing (a machine whose lookup fails).
 */
export function getentStub(root: string, home: string): string {
	const bin = join(root, ".getent-bin", home.replace(/[^A-Za-z0-9]/g, "_"));
	mkdirSync(bin, { recursive: true });
	const answer =
		home === "" ? "exit 2" : `echo 'test:x:1000:1000:test:${home}:/bin/sh'`;
	writeFileSync(join(bin, "getent"), `#!/bin/sh\n${answer}\n`);
	chmodSync(join(bin, "getent"), 0o755);
	return bin;
}
