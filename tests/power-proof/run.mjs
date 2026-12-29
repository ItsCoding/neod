// The power proof: Settings > Power & services and Settings > Logs & audit on whole Debian 13 machines, which really restart and switch off, driven
// through the page in a real browser. Runs on a CI runner with KVM (.github/workflows/power-proof.yml); the only computers it restarts are its own
// virtual machines, and it writes to its work folder only. Never run it on a machine you care about all the same: it needs /dev/kvm and 40 GB of room.
//   node tests/power-proof/run.mjs <group>
// What it does not show: a second computer (box-2), a real power button, Tailscale, and a certificate of Let's Encrypt.

import { Group } from "./report.mjs";

const GROUPS = {
	restart: ["./restart.mjs", "restart"],
	busy: ["./busy.mjs", "busy"],
	logs: ["./logs.mjs", "logs"],
	encrypted: ["./encrypted.mjs", "encrypted"],
};
const name = process.argv[2];
const found = GROUPS[name];
if (!found) throw new Error(`which group? ${Object.keys(GROUPS).join(", ")}`);
const group = new Group(name);
try {
	await (await import(found[0]))[found[1]](group);
} finally {
	await group.finish();
}
