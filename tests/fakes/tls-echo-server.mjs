// An HTTPS upstream with the certificate it is given, for the gateway tests: answers every request with the headers it saw,
// as JSON, and says it is the TLS one. node tls-echo-server.mjs <port> <cert.pem> <key.pem> [<bind address>].
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const [portText = "9443", certFile, keyFile, host = "0.0.0.0"] =
	process.argv.slice(2);
if (!certFile || !keyFile)
	throw new Error("usage: tls-echo-server.mjs <port> <cert> <key> [<host>]");

createServer(
	{ cert: readFileSync(certFile), key: readFileSync(keyFile) },
	(req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				tls: true,
				method: req.method,
				url: req.url,
				peer: req.socket.remoteAddress,
				headers: req.headers,
			}),
		);
	},
).listen(Number(portText), host, () =>
	console.log(`tls echo on ${host}:${portText}`),
);
