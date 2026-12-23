// A TCP connection over loopback that stays open.
//   node tcp-pair.mjs server <mib>          listens on 127.0.0.1, says its port, says "received" once <mib> MiB came in
//   node tcp-pair.mjs client <port> <mib>   sends <mib> MiB and says "sent"
// Neither side closes the socket.
import { connect, createServer } from "node:net";
import { commands, say } from "./protocol.mjs";

const [role, first, second] = process.argv.slice(2);
const MIB = 1024 * 1024;

if (role === "server") {
	const wanted = Number(first) * MIB;
	const server = createServer((socket) => {
		let bytes = 0;
		let told = false;
		socket.on("data", (data) => {
			bytes += data.length;
			if (told || bytes < wanted) return;
			told = true;
			say({
				event: "received",
				bytes,
				localPort: socket.localPort,
				peerPort: socket.remotePort,
			});
		});
	});
	server.listen(0, "127.0.0.1", () =>
		say({ event: "ready", pid: process.pid, port: server.address().port }),
	);
} else {
	say({ event: "ready", pid: process.pid });
	const socket = connect(Number(first), "127.0.0.1", () => {
		const chunk = Buffer.alloc(MIB, 0x6e);
		for (let i = 1; i < Number(second); i++) socket.write(chunk);
		socket.write(chunk, () =>
			say({ event: "sent", localPort: socket.localPort }),
		);
	});
}
commands();
