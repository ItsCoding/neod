// Throwaway helper for claude-bridge.test.ts. It runs as the login user inside the dev target and does what the mod does: reads
// ~/.config/neo/claude-bridge.json, expands the `~` of its socket, posts ONE poll over that socket and prints
// `{"status": <http status>, "body": <the answer>}`.
//
//   node claude-bridge-client.mjs <session id> [--token <other token>] [--ack '<json array>'] [--state idle|busy|waiting]
//                                 [--paused] [--commands '<json array>']
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";

const argv = process.argv.slice(2);
const session = argv.shift();
const option = (name) => {
	const at = argv.indexOf(name);
	return at < 0 ? undefined : argv[at + 1];
};
const config = JSON.parse(
	readFileSync(
		`${process.env.HOME ?? homedir()}/.config/neo/claude-bridge.json`,
		"utf8",
	),
);
const socketPath = config.socket.replace(
	/^~\//,
	`${process.env.HOME ?? homedir()}/`,
);
const token = option("--token") ?? config.token;
const body = JSON.stringify({
	v: 1,
	session,
	state: option("--state") ?? "idle",
	paused: argv.includes("--paused"),
	turn: false,
	mod: "0.2.0",
	acks: JSON.parse(option("--ack") ?? "[]"),
	...(option("--commands")
		? { commands: JSON.parse(option("--commands")) }
		: {}),
});
const req = request(
	{
		socketPath,
		path: "/claude-bridge/poll",
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"content-length": Buffer.byteLength(body),
		},
		timeout: 8_000,
	},
	(res) => {
		let text = "";
		res.on("data", (chunk) => {
			text += chunk;
		});
		res.on("end", () => {
			let parsed = null;
			try {
				parsed = JSON.parse(text);
			} catch {
				// not JSON
			}
			console.log(JSON.stringify({ status: res.statusCode, body: parsed }));
		});
	},
);
req.on("error", (error) => {
	console.log(JSON.stringify({ status: 0, error: error.code ?? "error" }));
});
req.on("timeout", () => req.destroy());
req.end(body);
