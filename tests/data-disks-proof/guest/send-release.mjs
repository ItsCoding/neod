// Runs inside the guest, as root: signs a release with a key made here, lets this neod trust that key, and uploads the release the way the page
// Settings > Updates does. (A published release is signed by the project's key; this build of a branch is not published.)
//   node send-release.mjs TARBALL      prints the version

import { execFileSync } from "node:child_process";
import {
	createHash,
	sign as cryptoSign,
	generateKeyPairSync,
	randomBytes,
} from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename } from "node:path";

const BASE = "http://127.0.0.1:8080";
const session = JSON.parse(readFileSync("/var/tmp/neoapi.session", "utf8"));
const tarball = process.argv[2];
const file = basename(tarball);
const version = /^neo-(.+)-linux-amd64\.tar\.gz$/.exec(file)[1];
const channel = version.includes("-local.") ? "local" : "beta";
const tar = (args) =>
	execFileSync("tar", args, { encoding: "utf8", maxBuffer: 1 << 28 });

const { publicKey, privateKey } = generateKeyPairSync("slh-dsa-sha2-128s");
const id = randomBytes(8);
const keyId = Buffer.from(id).reverse().toString("hex").toUpperCase();
const raw = publicKey.export({ format: "der", type: "spki" }).subarray(18);
const text = `untrusted comment: minisign2 public key ${keyId}\n${Buffer.concat([Buffer.from("SL"), id, raw]).toString("base64")}\n`;
// among the keys the installed release brought
mkdirSync("/usr/local/lib/neo/update/keys", { recursive: true });
writeFileSync("/usr/local/lib/neo/update/keys/proof.pub", text, {
	mode: 0o644,
});

const size = statSync(tarball).size;
const manifest = `${JSON.stringify(
	{
		format: "neo-release",
		v: 1,
		channel,
		version,
		arch: "amd64",
		file,
		sha256: createHash("sha256").update(readFileSync(tarball)).digest("hex"),
		size,
		unpackedBytes:
			tar(["-tvzf", tarball])
				.split("\n")
				.reduce((sum, line) => sum + Number(line.split(/\s+/)[2] ?? 0), 0) +
			(1 << 20),
		published: "2026-12-29T12:00:00Z",
		commit: "a".repeat(40),
		security: false,
		minFrom: "0.0.0",
		migrations: JSON.parse(
			tar(["-xzOf", tarball, "neo/app/drizzle/meta/_journal.json"]),
		).entries.length,
		notes: "A build of the data disks proof.",
	},
	null,
	2,
)}\n`;
const comment = `neo-release format=1 channel=${channel} version=${version} arch=amd64 file=${file}`;
const signed = cryptoSign(
	null,
	Buffer.concat([
		createHash("sha256").update(manifest).digest(),
		Buffer.from(comment),
	]),
	{ key: privateKey, context: Buffer.from("minisign") },
);
const signature = `untrusted comment: signature from minisign secret key\n${Buffer.concat([Buffer.from("SL"), id, signed]).toString("base64")}\ntrusted comment: ${comment}\n`;

const headers = {
	cookie: session.cookie,
	"x-neo-csrf": session.csrf,
	origin: "http://localhost:8080",
};
const mutate = async (path, input) => {
	const r = await fetch(`${BASE}/trpc/${path}`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	const body = await r.json();
	if (body.error) throw new Error(`${path}: ${body.error.message}`);
	return body.result.data;
};
const { uploadId, chunkBytes } = await mutate("neoUpdate.upload.begin", {
	fileName: file,
	sizeBytes: size,
});
const from = openSync(tarball, "r");
const chunk = Buffer.alloc(chunkBytes);
for (let at = 0; at < size; ) {
	const n = readSync(from, chunk, 0, chunkBytes, at);
	const r = await fetch(`${BASE}/upload/neo-update/${uploadId}`, {
		method: "PUT",
		headers: {
			...headers,
			"content-type": "application/octet-stream",
			"x-neo-offset": String(at),
		},
		body: chunk.subarray(0, n),
	});
	if (r.status !== 204)
		throw new Error(`the piece at ${at}: ${r.status} ${await r.text()}`);
	at += n;
}
closeSync(from);
const summary = await mutate("neoUpdate.upload.finish", {
	uploadId,
	manifest,
	signature,
});
console.error(JSON.stringify(summary).slice(0, 1500));
console.log(version);
