// Run as the neo user inside the dev target, from /opt/neo/current/app (so the release's packages resolve):
//   node gateway-caddy-scenario.mjs client     the real CaddyAdmin client against the real admin socket
//   node gateway-caddy-scenario.mjs acme       prints the acme configuration of the real builder, for `caddy validate`
import { createRealCaddy } from "@neo/host";

const mode = process.argv[2];

if (mode === "client") {
	const caddy = createRealCaddy({});
	const ping = await caddy.ping();
	const config = await caddy.config();
	// load the very configuration that is running, forced: Caddy reloads it
	await caddy.load(config, { force: true });
	const again = await caddy.config();
	console.log(
		JSON.stringify({
			version: ping.version,
			same: JSON.stringify(again) === JSON.stringify(config),
			hasAdmin: typeof config.admin === "object",
		}),
	);
} else if (mode === "acme") {
	const { buildCaddyConfig } = await import(
		"/opt/neo/current/app/dist/gateway/caddy-config.js"
	);
	const config = buildCaddyConfig({
		names: { base: "example.test", sub: "lab" },
		listen: { lan: "127.0.0.1", tailscale: null },
		panelPort: 8080,
		routes: [],
		issuer: "acme",
		acmeCa: "staging",
		tokenFile: process.argv[3],
		adminSocket: "unix//run/neo-caddy/admin.sock|0660",
		storageRoot: "/var/lib/neo-caddy/data",
	});
	console.log(JSON.stringify(config));
} else {
	console.error("usage: client|acme");
	process.exit(2);
}
