// The data disks proof: what fakes and loop devices cannot show, on whole virtual machines with real disks, restarts and power cuts.
// Runs on a CI runner with KVM (.github/workflows/data-disks-proof.yml); it touches nothing but its work folder. Never run it on a
// machine you care about all the same: it needs /dev/kvm and some 40 GB of room.
//   node tests/data-disks-proof/run.mjs <group>
// A power cut is a killed QEMU: what the guest had not flushed is lost. What a drive's own cache would lose besides is not shown by it.

import { Group } from "./report.mjs";

const GROUPS = {
	plain: ["./plain.mjs", "plain"],
	enc: ["./enc.mjs", "enc"],
	"enc-again": ["./enc.mjs", "encAgain"],
	"enc-setup": ["./enc.mjs", "encSetup"],
	"enc-slow": ["./enc.mjs", "encSlow"],
	moved: ["./moved.mjs", "moved"],
	"moved-ssd": ["./way.mjs", "movedSsd"],
	"moved-trap": ["./way.mjs", "movedTrap"],
	update: ["./update.mjs", "update"],
	locked: ["./locked.mjs", "locked"],
	docker: ["./docker.mjs", "docker"],
	"docker-enc": ["./docker.mjs", "dockerEnc"],
	"docker-more": ["./docker.mjs", "dockerMore"],
	"docker-cut-away": ["./docker.mjs", "dockerCutAway"],
	"docker-cut-home": ["./docker.mjs", "dockerCutHome"],
	apps: ["./apps.mjs", "apps"],
	"apps-enc": ["./apps.mjs", "appsEnc"],
	"apps-cut": ["./apps.mjs", "appsCut"],
	"apps-cut-fine": ["./apps.mjs", "appsCutFine"],
	"apps-cut-name": ["./apps.mjs", "appsCutName"],
	"apps-cut-name-back": ["./apps.mjs", "appsCutNameBack"],
	"apps-cut-idle": ["./apps.mjs", "appsCutIdle"],
	"apps-cut-stopped": ["./apps.mjs", "appsCutStopped"],
	"apps-cut-twin": ["./apps.mjs", "appsCutTwin"],
	"apps-cut-off": ["./apps.mjs", "appsCutOff"],
	"apps-cut-off-unless": ["./apps.mjs", "appsCutOffUnless"],
	"apps-cut-ran": ["./apps.mjs", "appsCutRan"],
	"apps-away": ["./race.mjs", "away"],
	"apps-race": ["./race.mjs", "race"],
	"apps-end": ["./race.mjs", "ended"],
	"read-only": ["./race.mjs", "readOnly"],
	"apps-paused": ["./apps.mjs", "appsPaused"],
	"apps-kill": ["./apps.mjs", "appsKill"],
	drop: ["./drop.mjs", "drop"],
	"drop-enc": ["./drop.mjs", "dropEnc"],
	swap: ["./drop.mjs", "swap"],
	"swap-app": ["./drop.mjs", "swapApp"],
	"swap-copy": ["./drop.mjs", "swapCopy"],
	machines: ["./machines.mjs", "machines"],
	"machines-enc": ["./machines.mjs", "machinesEnc"],
	"machines-cut": ["./machines.mjs", "machinesCut"],
	rest: ["./rest.mjs", "rest"],
};
const name = process.argv[2];
const found = GROUPS[name];
if (!found) throw new Error(`which group? ${Object.keys(GROUPS).join(", ")}`);
const group = new Group(name);
try {
	(await import(found[0]))[found[1]](group);
} finally {
	group.finish();
}
