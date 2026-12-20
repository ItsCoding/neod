// Throwaway helper for iso-download.test.ts. It is not shipped. A tiny file server, run with the release's Node
// (/opt/neo/node/bin/node) inside a dev-target container: `node static-server.mjs <port>`.
//   /test.iso            1 MiB of the byte 0x37
//   /redirect-test       302 to /test.iso
//   /redirect-metadata   302 to the cloud metadata address
//   /redirect-loopback   302 to 127.0.0.1
//   /slow.iso            200, then one byte every second without end (the idle timeout and cancel tests)
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? "8099");
const body = Buffer.alloc(1_048_576, 0x37);

createServer((req, res) => {
	switch (req.url) {
		case "/test.iso":
			res.writeHead(200, {
				"content-length": String(body.length),
				"content-type": "application/octet-stream",
			});
			return res.end(body);
		case "/redirect-test":
			res.writeHead(302, { location: "/test.iso" });
			return res.end();
		case "/redirect-metadata":
			res.writeHead(302, {
				location: "http://169.254.169.254/latest/meta-data/",
			});
			return res.end();
		case "/redirect-loopback":
			res.writeHead(302, { location: "http://127.0.0.1:8099/test.iso" });
			return res.end();
		case "/slow.iso": {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			const timer = setInterval(() => res.write("x"), 1000);
			res.on("close", () => clearInterval(timer));
			return;
		}
		default:
			res.writeHead(404);
			return res.end();
	}
}).listen(port, "0.0.0.0", () => console.log(`listening on ${port}`));
