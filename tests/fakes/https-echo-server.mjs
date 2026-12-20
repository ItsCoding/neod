// A tiny HTTPS upstream with a self-signed certificate, for the gateway tests: answers every request with a line of text.
// node https-echo-server.mjs <port> [<bind address>]. The certificate is made at start (openssl) and is not trusted by anyone.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = Number(process.argv[2] ?? "9443");
const host = process.argv[3] ?? "0.0.0.0";
const dir = mkdtempSync(join(tmpdir(), "https-echo-"));
const made = spawnSync(
	"openssl",
	[
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		join(dir, "key.pem"),
		"-out",
		join(dir, "cert.pem"),
		"-days",
		"1",
		"-subj",
		"/CN=selfsigned.invalid",
	],
	{ encoding: "utf8" },
);
if (made.status !== 0) throw new Error(`openssl failed: ${made.stderr}`);

createServer(
	{
		key: readFileSync(join(dir, "key.pem")),
		cert: readFileSync(join(dir, "cert.pem")),
	},
	(req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		// the first line is what the tests look for; the second one tells what the proxy sent (Host, X-Forwarded-*)
		res.end(
			`https upstream: ${req.method} ${req.url}\n${JSON.stringify({ headers: req.headers })}\n`,
		);
	},
).listen(port, host, () => console.log(`https echo on ${host}:${port}`));
