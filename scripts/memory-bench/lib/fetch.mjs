// Every download has a pin that is checked before the bytes are used: a SHA-256 for a file, a full commit id for a git source.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	renameSync,
	rmSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export async function sha256Of(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/** Puts the file at `url` into `dest`, unless it is there already. Nothing with another checksum ever stays at `dest`. */
export async function fetchPinned(url, sha256, dest) {
	const name = basename(dest);
	if (existsSync(dest)) {
		if ((await sha256Of(dest)) === sha256) return;
		rmSync(dest);
	}
	mkdirSync(dirname(dest), { recursive: true });
	const temporary = `${dest}.tmp-${process.pid}`;
	try {
		const response = await fetch(url);
		if (!response.ok || !response.body)
			throw new Error(`download failed: ${name}: HTTP ${response.status}`);
		await pipeline(
			Readable.fromWeb(response.body),
			createWriteStream(temporary),
		);
		if ((await sha256Of(temporary)) !== sha256)
			throw new Error(`checksum mismatch: ${name}`);
		renameSync(temporary, dest);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** A shallow copy of one commit of a git repository in `dir`, limited to the folders in `sparse` when there are any. */
export function checkoutPinned(repo, commit, dir, sparse = []) {
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 1 << 26,
		}).trim();
	const isThere = () => {
		try {
			return (
				git("rev-parse", "HEAD") === commit &&
				git("status", "--porcelain") === ""
			);
		} catch {
			return false;
		}
	};
	if (existsSync(`${dir}/.git`) && isThere()) return;
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	git("init", "--quiet");
	git("remote", "add", "origin", repo);
	if (sparse.length > 0) git("sparse-checkout", "set", ...sparse);
	git(
		"fetch",
		"--quiet",
		"--depth",
		"1",
		"--filter=blob:none",
		"origin",
		commit,
	);
	git("checkout", "--quiet", "FETCH_HEAD");
	const head = git("rev-parse", "HEAD");
	if (head !== commit) throw new Error(`commit mismatch: ${repo}: got ${head}`);
}
