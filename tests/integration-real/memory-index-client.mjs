// One connection to Memory's search index, as neod makes it: sends the requests of the second argument in turn and prints
// their replies as one JSON array. Run in the dev target by memory-index.test.ts. A frame is 4 bytes of length and JSON.
import { connect } from "node:net";

const [path, requests] = process.argv.slice(2);
const queue = JSON.parse(requests);
const replies = [];
const socket = connect(path);
let held = Buffer.alloc(0);

const send = () => {
	const body = Buffer.from(
		JSON.stringify({ id: replies.length + 1, request: queue[replies.length] }),
	);
	const head = Buffer.alloc(4);
	head.writeUInt32BE(body.length);
	socket.write(Buffer.concat([head, body]));
};

const timer = setTimeout(() => process.exit(2), 60_000);
socket.on("connect", send);
socket.on("data", (chunk) => {
	held = Buffer.concat([held, chunk]);
	while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
		const end = 4 + held.readUInt32BE(0);
		replies.push(JSON.parse(held.subarray(4, end).toString()).reply);
		held = held.subarray(end);
		if (replies.length < queue.length) {
			send();
			continue;
		}
		clearTimeout(timer);
		console.log(JSON.stringify(replies));
		socket.end();
	}
});
socket.on("close", () => {
	// a socket that could not be connected closes too: its code stays
	if (replies.length < queue.length) process.exitCode ||= 3;
	clearTimeout(timer);
});
socket.on("error", (error) => {
	console.error(error.code);
	process.exitCode = 1;
});
