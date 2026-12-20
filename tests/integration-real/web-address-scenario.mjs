// Throwaway helper for web-address.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the
// installed app's own code, while neo.service is stopped: the real Gateway (real Caddy through its admin socket, the real
// database with the names and the certificate) and the real WebAddressService, with a machine list that is a stub (the
// container has no VMs). The "machine" is the second dev-target container: its address and its two upstreams (plain and
// self-signed https) are the machine's web server.
//
// Arguments: <machine address> <http port> <https port> <other private address> <ts address>.
// Prints `CHECKPOINT <name>` and waits for a line on stdin there (the test looks at the gateway meanwhile), and a last
// line `RESULT <json>`.
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";

const [VM_IP, HTTP_PORT, HTTPS_PORT, OTHER_IP, TS_IP] = process.argv.slice(2);
const app = "/opt/neo/current/app";
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);
const { Gateway } = await import(`${app}/dist/gateway/service.js`);
const { WebAddressService, machineUpstreamCheck } = await import(
	`${app}/dist/machines/web-address.js`
);
const { openDb } = await import(`${app}/dist/db/open.js`);
const { runMigrations } = await import(`${app}/dist/db/migrate.js`);
const { machineUpstream, tunnelInput } = await import(
	`${app}/dist/publishing/tunnel-input.js`
);

const step = (m) => console.error(`step: ${m}`);
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
// The tunnel server (Caddy's second server on 127.0.0.1:8444) is rebuilt from the public_hostname rows before every
// checkpoint, the way the Publishing service does it after every gateway change.
let refreshTunnel = async () => {};
async function checkpoint(name) {
	await refreshTunnel();
	console.log(`CHECKPOINT ${name}`);
	await lines.next();
}

step("imports done");
const db = openDb("/var/lib/neo/neo.db");
runMigrations(db);
const host = createHost(
	{ NEO_HOST: "real" },
	{
		caddy: { socket: "/run/neo-caddy/admin.sock" },
		tailscale: { bin: process.env.NEO_TAILSCALE_BIN },
	},
);
const gateway = new Gateway({
	db,
	clock: Date.now,
	caddy: host.caddy,
	units: host.units,
	addresses: host.addresses,
	panelPort: 8080,
	issuer: "internal",
	acmeCa: "production",
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	cloudflare: { api: process.env.NEO_CLOUDFLARE_API },
	tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
	ownAddresses: () =>
		Object.values(networkInterfaces())
			.flat()
			.filter((i) => i?.family === "IPv4")
			.map((i) => i?.address ?? ""),
});
gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
step("gateway created");
await gateway.start();
step("gateway started");

const machine = {
	id: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
	name: "dev-vm",
	state: "running",
	ip: VM_IP,
};
// The machine list is a stub. `deleted` models the machine being deleted: a public name then finds no machine.
let deleted = false;
const machines = () => (deleted ? [] : [machine]);
// A public name of the machine stores its own target (pinned when it was saved) and no web address is involved: the tunnel
// finds the machine and calls `machineUpstream` with the row, the very call Publishing.machineRoute makes.
const TUNNEL_PORT = 8444;
const INGRESS_PORT = 8091;
let lastTunnel = null;
refreshTunnel = async () => {
	const input = tunnelInput({
		db,
		store: { byId: () => undefined },
		ipam: { forStack: () => [] },
		port: TUNNEL_PORT,
		ingressPort: INGRESS_PORT,
		machineRoute: (row) =>
			machineUpstream(
				gateway,
				machines().find((m) => m.id === row.machineId),
				row,
			),
	});
	const key = JSON.stringify(input);
	if (key === lastTunnel) return;
	await gateway.setTunnel(input);
	lastTunnel = key;
};
const PUBLIC_NAME = "app.pub.example.test";
// The public name has its own target: the https upstream on its port, pinned to the address the machine reports now.
const putPublicName = () =>
	db.$client
		.prepare(
			"insert into public_hostname (id, machine_id, kind, hostname, zone, service, port, machine_host, machine_scheme, machine_tls_insecure, access, enabled, dns_state, created_at) values (?, ?, 'machine', ?, 'pub.example.test', null, ?, ?, 'https', 1, ?, 1, 'ok', ?)",
		)
		.run(
			"machinepub01",
			machine.id,
			PUBLIC_NAME,
			Number(HTTPS_PORT),
			VM_IP,
			JSON.stringify({ mode: "public" }),
			Date.now(),
		);
const web = new WebAddressService({
	db,
	gateway,
	machines,
	clock: Date.now,
});
const WHO = { actor: "scenario", ip: "127.0.0.1" };
const OP = "11111111-1111-4111-8111-111111111111";
const base = { name: "dev-vm", opId: OP, tlsInsecure: false };
const attempt = async (fn) => {
	try {
		return { ok: await fn() };
	} catch (e) {
		return { code: e.code, message: e.message };
	}
};
const result = {};

step("first set");
result.before = web.get("dev-vm");
// the public name exists before the machine has any web address: it is served by its own target
putPublicName();
await checkpoint("name-alone");
// the first web address: label app, plain http on the echo port
result.set = await attempt(() =>
	web.set(
		{ ...base, label: "app", port: Number(HTTP_PORT), scheme: "http" },
		WHO,
	),
);
const slotA = result.set.ok?.slot;
await checkpoint("http-up");
result.verify = await attempt(() => web.verify("dev-vm", slotA));

// the second web address: another label on another port, the https upstream (first with the certificate check on)
result.httpsStrict = await attempt(() =>
	web.set(
		{ ...base, label: "tls", port: Number(HTTPS_PORT), scheme: "https" },
		WHO,
	),
);
const slotB = result.httpsStrict.ok?.slot;
await checkpoint("https-strict");
result.httpsInsecure = await attempt(() =>
	web.set(
		{
			...base,
			slot: slotB,
			label: "tls",
			port: Number(HTTPS_PORT),
			scheme: "https",
			tlsInsecure: true,
		},
		WHO,
	),
);
await checkpoint("https-insecure");
result.list = web.list();

// hostile labels and addresses: none of them reaches Caddy
result.hostileLabels = {};
for (const label of ["{file./etc/passwd}", "a.b", "neo", "../x", "app\nport"])
	result.hostileLabels[label] = await attempt(() =>
		web.set({ ...base, label, port: 80, scheme: "http" }, WHO),
	);
result.hostileAddresses = {};
for (const [why, ip] of [
	["loopback", "127.0.0.1"],
	["tailscale", TS_IP],
	["public", "8.8.8.8"],
	["link-local", "169.254.1.1"],
	[
		"this host",
		Object.values(networkInterfaces())
			.flat()
			.find((i) => i?.family === "IPv4" && !i.internal)?.address,
	],
]) {
	machine.ip = ip;
	result.hostileAddresses[why] = await attempt(() =>
		web.set({ ...base, label: "other", port: 80, scheme: "http" }, WHO),
	);
}
machine.ip = VM_IP;
result.otherRoutes = gateway.routes().map((r) => r.label);
await checkpoint("hostile");

// the machine gets another address: every web address reports it, none is followed, and the public name is not served
machine.ip = OTHER_IP;
result.mismatch = web.get("dev-vm");
await checkpoint("mismatch");
machine.ip = VM_IP;

// stopped machine: no web address can be saved, and the public name is not served until it runs at its pinned address
machine.state = "stopped";
result.stopped = await attempt(() =>
	web.set({ ...base, label: "app", port: 80, scheme: "http" }, WHO),
);
await checkpoint("stopped");
machine.state = "running";
await checkpoint("running-again");

// removing one web address takes only that address: the other one and the public name stay. The `tls` address is the one
// removed and `app` (plain http, another port) is kept: the public name's target is the https port, which the kept address
// does not use, so a name that followed a web address would stop being served (or change upstream) here.
result.remove = await attempt(() =>
	web.remove({ name: "dev-vm", slot: slotB, opId: OP }, WHO),
);
result.afterRemove = web.get("dev-vm").map((a) => a.label);
await checkpoint("removed-one");

// deleting the machine removes its web addresses; the public name row stays here (the scenario has no Cloudflare
// cleanup) and the tunnel finds no machine for it
result.beforeForget = web.get("dev-vm").length;
await web.forget(machine, WHO);
deleted = true;
result.afterForget = web.list();
await checkpoint("forgotten");

db.$client
	.prepare("delete from public_hostname where id = ?")
	.run("machinepub01");
await refreshTunnel();

gateway.stop();
db.$client.close();
// the gateway keeps timers and sockets of the host drivers alive: end the process once the result is out
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`, () =>
	process.exit(0),
);
