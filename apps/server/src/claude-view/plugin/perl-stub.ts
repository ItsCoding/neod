import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A PATH folder whose `perl` is the real one with the named modules made unloadable, like a Debian machine that has only
 * `perl-base` (no `Time::HiRes`, say). Modules are given as `Time::HiRes`; `use` of one of them dies at compile time.
 */
export function perlWithout(root: string, modules: string[]): string {
	const real = spawnSync("/bin/sh", ["-c", "command -v perl"], {
		encoding: "utf8",
	}).stdout.trim();
	const bin = join(root, ".perl-bin", modules.join("_").replace(/\W/g, "_"));
	const lib = join(bin, "lib");
	mkdirSync(lib, { recursive: true });
	for (const name of modules) {
		const file = join(lib, `${name.split("::").join("/")}.pm`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `die "${name} is not in perl-base\\n";\n`);
	}
	writeFileSync(
		join(bin, "perl"),
		`#!/bin/sh\nexec '${real}' -I'${lib}' "$@"\n`,
	);
	chmodSync(join(bin, "perl"), 0o755);
	return bin;
}
