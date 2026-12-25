// The public sign-in server as built, in front of a stand-in for neod, for the OpenID conformance suite (README.md).
// It differs from a real install in the two switches a test harness has: a sign-in page of one button, because the
// suite's browser cannot use a passkey, and no PKCE, because the suite's basic plan sends none.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createSignInServer } from "../../apps/server/dist/signin-public/server.js";
import {
	fakeNeod,
	testKey,
} from "../../apps/server/dist/signin-public/test-support.js";

/** The suite's configuration is the one list of the clients. */
const suite = JSON.parse(
	readFileSync(new URL("./config.json", import.meta.url), "utf8"),
);
const provider = new URL(suite.server.discoveryUrl);
const callback = `https://localhost.emobix.co.uk:8443/test/a/${suite.alias}/callback`;

const person = {
	sub: "person-user",
	email: "user@example.com",
	name: "A User",
	preferred_username: "user",
	groups: ["owner"],
};

const tls = (name: string) => {
	const path = process.env[name];
	if (!path) throw new Error(`${name} names no file`);
	return readFileSync(path);
};

const neod = fakeNeod({
	config: {
		hostname: provider.host,
		rpId: "example.com",
		version: "1",
		keys: [
			(await testKey("conformance-1")) as unknown as Record<string, unknown>,
		],
		clients: [],
	},
});
neod.state.clients = [
	suite.client,
	suite.client2,
	suite.client_secret_post,
].map((client) => ({ ...client, redirect_uris: [callback] }));
neod.state.people = new Map([[person.sub, person]]);

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in</title></head><body>
<button id="signin" type="button">Sign in</button>
<script>
document.getElementById("signin").onclick = function () {
	// synchronous, so the click itself leaves the page: the suite's browser does not wait for a background request
	var call = new XMLHttpRequest();
	call.open("POST", location.pathname + "/verify", false);
	call.setRequestHeader("content-type", "application/json");
	call.send("{}");
	location.assign(JSON.parse(call.responseText).redirectTo);
};
</script></body></html>`;

const server = await createSignInServer({
	api: neod.api,
	trustForwardedFrom: "loopback",
	requirePkce: false,
	login: {
		show: () => ({
			html: PAGE,
			csp: "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'",
		}),
		verify: async () => ({ sub: person.sub }),
	},
});
await server.listen({ host: "127.0.0.1", port: 0 });
const inner = (server.server.address() as AddressInfo).port;

// The TLS front, with a throwaway certificate. The whole suite runs from one address, and the server's limits per
// address are tested elsewhere: each request is passed on as from an address of its own.
let requests = 0;
createServer(
	{ cert: tls("CONFORMANCE_TLS_CERT"), key: tls("CONFORMANCE_TLS_KEY") },
	(incoming, answer) => {
		requests += 1;
		const passed = request(
			{
				host: "127.0.0.1",
				port: inner,
				method: incoming.method,
				path: incoming.url,
				headers: {
					...incoming.headers,
					"x-forwarded-for": `10.${(requests >> 8) % 256}.${requests % 256}.1`,
					"x-forwarded-host": incoming.headers.host,
					"x-forwarded-proto": "https",
				},
			},
			(reply) => {
				// for a run that fails: the suite's own log does not say what was refused
				const status = reply.statusCode ?? 502;
				if (status >= 400)
					console.log(
						`${status} ${incoming.method} ${incoming.url?.split("?")[0]}`,
					);
				// the suite's browser takes its screenshot only of an HTML page: the sign-in's refusal in plain words is
				// passed on as one, with the same status and words
				if (
					status === 400 &&
					incoming.url?.startsWith("/authorize?") &&
					reply.headers["content-type"]?.startsWith("text/plain")
				) {
					let words = "";
					reply.setEncoding("utf8");
					reply.on("data", (part) => {
						words += part;
					});
					reply.on("end", () => {
						const { "content-length": _, ...headers } = reply.headers;
						answer.writeHead(status, {
							...headers,
							"content-type": "text/html; charset=utf-8",
						});
						answer.end(
							`<!doctype html><pre>${words.replaceAll("<", "&lt;")}</pre>`,
						);
					});
					return;
				}
				answer.writeHead(status, reply.headers);
				reply.pipe(answer);
			},
		);
		passed.on("error", () => answer.writeHead(502).end());
		incoming.pipe(passed);
	},
).listen(
	Number(provider.port || 443),
	process.env.CONFORMANCE_BIND ?? "127.0.0.1",
	() => console.log(`the sign-in answers as ${provider.origin}`),
);
