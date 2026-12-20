// The strict schema check of the build workflow: every manifest given must parse as a NeoReleaseManifest of the built shared
// package (packages/shared/dist, so `tsc -b` first), and the tarball named in it, next to the manifest, must have its size and
// SHA-256. Usage: node scripts/check-release-manifest.mjs <manifest>...
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NeoReleaseManifest } from "../packages/shared/dist/index.js";

const paths = process.argv.slice(2);
if (paths.length === 0) {
	console.error("usage: check-release-manifest.mjs <manifest>...");
	process.exit(2);
}
let bad = 0;
for (const path of paths) {
	try {
		const text = readFileSync(path, "utf8");
		const manifest = NeoReleaseManifest.parse(JSON.parse(text));
		const tarball = readFileSync(join(dirname(path), manifest.file));
		if (tarball.length !== manifest.size) throw new Error("size");
		if (createHash("sha256").update(tarball).digest("hex") !== manifest.sha256)
			throw new Error("sha256");
		console.log(`ok ${manifest.channel} ${manifest.version} ${manifest.arch}`);
	} catch {
		console.error(
			`check-release-manifest: ${path} is not a valid manifest of its tarball`,
		);
		bad++;
	}
}
process.exit(bad === 0 ? 0 : 1);
