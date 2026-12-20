// Merges neo's Docker daemon settings into /etc/docker/daemon.json without ever changing a key the owner set.
//
//   node merge-daemon-json.mjs <daemon.json> <daemon.neo.json> --pool CIDR --proxy CIDR --lan CIDR
//
// - Keys that are missing in <daemon.json> are added from <daemon.neo.json> (the token @POOL@ becomes --pool).
// - Keys that are there stay exactly as the owner wrote them (log-driver, log-opts, default-address-pools, ...).
// - A key that cannot work with neo makes it stop with exit 4 and a message that names the key: "iptables": false (no
//   container networking and no NEO-DOCKER rules), "firewall-backend": "nftables" (the rules are iptables rules), and a
//   "bip" or "default-address-pools" entry that overlaps neo-proxy or the pool of the stacks that may reach the LAN.
// - stdout is "changed" or "unchanged". The file is written (atomically, mode 0644) only when something changed.
// Exit codes: 0 ok, 2 usage, 4 conflict or unreadable daemon.json.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const [, , file, neoFile, ...flags] = process.argv;
const args = {};
for (let i = 0; i < flags.length; i += 2) args[flags[i]] = flags[i + 1];
if (
	!file ||
	!neoFile ||
	!args["--pool"] ||
	!args["--proxy"] ||
	!args["--lan"]
) {
	console.error(
		"usage: merge-daemon-json.mjs <daemon.json> <daemon.neo.json> --pool CIDR --proxy CIDR --lan CIDR",
	);
	process.exit(2);
}

const conflict = (message) => {
	console.error(`${file}: ${message}`);
	process.exit(4);
};

const range = (cidr) => {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
		cidr,
	);
	if (!m) return null;
	const [a, b, c, d, bits] = m.slice(1).map(Number);
	if ([a, b, c, d].some((n) => n > 255) || bits > 32) return null;
	const ip = ((a * 256 + b) * 256 + c) * 256 + d;
	const size = 2 ** (32 - bits);
	const first = Math.floor(ip / size) * size;
	return [first, first + size - 1];
};
const overlaps = (x, y) => {
	const rx = range(x);
	const ry = range(y);
	return rx !== null && ry !== null && rx[0] <= ry[1] && ry[0] <= rx[1];
};

let existing = {};
let text = "";
try {
	text = readFileSync(file, "utf8");
} catch (error) {
	if (error.code !== "ENOENT") conflict(`cannot read it: ${error.message}`);
}
if (text.trim() !== "") {
	try {
		existing = JSON.parse(text);
	} catch (error) {
		conflict(
			`is not valid JSON (${error.message}); fix or remove it, then run the installer again`,
		);
	}
	if (
		existing === null ||
		typeof existing !== "object" ||
		Array.isArray(existing)
	)
		conflict("must be a JSON object");
}

if (existing.iptables === false)
	conflict(
		'"iptables": false cannot be used with neod: containers would have no network and neod\'s NEO-DOCKER rules would not apply. Remove the key.',
	);
const backend = existing["firewall-backend"];
if (typeof backend === "string" && backend.startsWith("nftables"))
	conflict(
		`"firewall-backend": "${backend}" cannot be used with neod: its firewall rules are iptables rules (DOCKER-USER). Remove the key.`,
	);

const reserved = [args["--proxy"], args["--lan"]];
if (typeof existing.bip === "string") {
	// "172.17.0.1/16" is an address with a prefix; `range` takes the network it sits in.
	for (const r of reserved)
		if (overlaps(existing.bip, r))
			conflict(
				`"bip": "${existing.bip}" overlaps ${r}, which neod uses for Docker networks. Choose another bip or change the neod range with the installer flags.`,
			);
}
if (Array.isArray(existing["default-address-pools"])) {
	for (const pool of existing["default-address-pools"]) {
		const base = pool && typeof pool.base === "string" ? pool.base : "";
		for (const r of reserved)
			if (overlaps(base, r))
				conflict(
					`"default-address-pools" entry "${base}" overlaps ${r}, which neod uses for Docker networks. Change the pool or the neod range with the installer flags.`,
				);
	}
}

const neo = JSON.parse(
	readFileSync(neoFile, "utf8").replaceAll("@POOL@", args["--pool"]),
);
const merged = { ...existing };
let changed = false;
for (const [key, value] of Object.entries(neo)) {
	if (!(key in merged)) {
		merged[key] = value;
		changed = true;
	}
}

if (changed) {
	const out = `${JSON.stringify(merged, null, 2)}\n`;
	const tmp = `${file}.neo-new`;
	writeFileSync(tmp, out, { mode: 0o644 });
	renameSync(tmp, file);
}
console.log(changed ? "changed" : "unchanged");
