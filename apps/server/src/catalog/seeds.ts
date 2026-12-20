import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogApp } from "@neo/shared";

/**
 * Seed and mounted files of a catalog app (Runtipi `data/`, Dokploy `files/`), written into the new project's folder.
 *
 * They are readable (0644) and their folders searchable (0755), not private to neo's system user: they are bind-mounted into
 * containers that run as another user (Grafana 472, images with PUID 1000), and a private file is EACCES there. That is safe
 * because a seeded file is the catalog's own public bytes and never holds a secret neo made or the owner typed: the
 * converters make an app manual when a file repeats a secret they replaced (`has a file that uses a secret`, Dokploy and
 * Runtipi alike), the file is written byte for byte as the catalog has it, and neither rendering nor install puts a value into
 * it. The project folder around them is group-writable and setgid (`PROJECT_DIR_MODE`, 0o2775), so every user of the host can
 * read these files: what the catalog itself ships as a default (a sample password in a config) is as public as the catalog
 * is, and a file that would hold anything of the owner's is not seeded. The limit: a seeded folder is owned by neo, so a
 * non-root container cannot write to it; an app that has to write there needs a folder of the owner's (which neo hands to the
 * app's user), not a seeded one.
 */
export function writeSeeds(
	root: string,
	files: NonNullable<CatalogApp["extraFiles"]>,
) {
	let bytes = 0;
	if (files.length > 128 || !lstatSync(root).isDirectory())
		throw Error("Invalid seed directory");
	for (const file of files) {
		const parts = file.path.split("/");
		if (
			(parts[0] !== "data" && parts[0] !== "files") ||
			parts.length < 2 ||
			parts.length > 12 ||
			parts.some(
				(p) => !/^[-a-zA-Z0-9_.]{1,120}$/.test(p) || p === "." || p === "..",
			)
		)
			throw Error("Invalid seed path");
		const data = Buffer.from(file.base64, "base64");
		bytes += data.length;
		if (data.length > 262144 || bytes > 1048576)
			throw Error("Seed data too large");
		let dir = root;
		for (const part of parts.slice(0, -1)) {
			dir = join(dir, part);
			try {
				mkdirSync(dir, { mode: 0o755 });
				// the umask may have taken bits away
				chmodSync(dir, 0o755);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}
			if (!lstatSync(dir).isDirectory()) throw Error("Invalid seed directory");
		}
		const path = join(root, file.path);
		writeFileSync(path, data, { flag: "wx", mode: 0o644 });
		chmodSync(path, 0o644);
	}
}
