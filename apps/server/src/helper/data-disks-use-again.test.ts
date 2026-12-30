import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	formatRecoveryKey,
	newRecoveryKey,
	recoveryPassphrase,
} from "../statelock/recovery.js";
import {
	type StandinState,
	standin,
	standinHeader,
} from "./cryptsetup-standin.js";
import {
	base,
	blank,
	DISK_ID,
	encryptedSystem,
	LUKS,
	type N,
	photos,
	rig,
	SDB,
	U_NEW,
	UID,
} from "./data-disks-world.js";
import { type DiskKeyRequest, runDiskKeyChild } from "./disk-key-child.js";

// `sudo neo disks use-again` from its first look to its last, with the real child behind the operation: what a cut leaves is found by
// the next run the way the owner does it, by the same command, and not by asking the child for the step that is missing.

const VOLUME = "77777777-1111-2222-3333-444455556666";
const KEY = newRecoveryKey();
const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");

function host() {
	const r = rig(
		encryptedSystem(),
		photos({}, { fstype: LUKS, uuid: VOLUME }),
		blank(),
	);
	const { world } = r;
	const part = (world.lsblk[1] as { children: N[] }).children[0] as N;
	const [dir, handoff, state] = ["keys", "run", "volume.json"].map((name) =>
		join(base, name),
	) as [string, string, string];
	for (const path of [dir, handoff]) {
		rmSync(path, { recursive: true, force: true });
		mkdirSync(path, { mode: 0o700 });
	}
	writeFileSync(
		state,
		JSON.stringify({
			volume: VOLUME,
			slots: { 0: b64("their key"), 1: b64(recoveryPassphrase(KEY)) },
			open: [],
			log: [],
		} satisfies StandinState),
	);
	const now = () => JSON.parse(readFileSync(state, "utf8")) as StandinState;
	const ours = () => {
		try {
			return b64(readFileSync(join(dir, "disk1.key")));
		} catch {
			return null;
		}
	};
	world.inside.set(VOLUME, { fstype: "ext4", uuid: U_NEW });
	world.child.set("peek", {
		ok: true,
		entries: [],
		more: 0,
		empty: true,
		marker: { diskId: DISK_ID, slot: "disk3", fsUuid: U_NEW },
		neodTaken: false,
		neod: null,
		totalBytes: 3000,
		freeBytes: 1000,
	});
	/** The call of cryptsetup the power goes at; `worked`: right behind it. */
	const cut = { at: 0, worked: false, calls: 0 };
	world.keyChild = async (request) => {
		const answer = await runDiskKeyChild(request as DiskKeyRequest, {
			dir,
			handoff,
			rootUid: UID,
			now: Date.now,
			store: async () => {
				throw new Error("no share");
			},
			cryptsetup: async (args, stdin) => {
				cut.calls += 1;
				const gone = cut.calls === cut.at;
				if (gone && !cut.worked) throw new Error("the power went");
				const code = standin(state, args, () => Buffer.from(stdin ?? ""));
				if (code === 0 && args[0] === "open" && args.includes("--readonly"))
					world.openVolume(part, args.at(-1) ?? "", true);
				if (gone) throw new Error("the power went");
				return code;
			},
		});
		return answer;
	};
	const command = async () => {
		writeFileSync(join(handoff, "disk1"), formatRecoveryKey(KEY), {
			mode: 0o600,
		});
		// what the start of the system would open the disk with
		if (now().slots[0] === ours()) world.foreignKey.delete(VOLUME);
		else world.foreignKey.add(VOLUME);
		cut.calls = 0;
		return r.drive("datadisk.unlock", SDB, {
			partition: "/dev/sdb1",
			slot: "disk1",
			fits: { not: [] },
		});
	};
	return { command, cut, now, ours, header: join(dir, "disk1.header") };
}

it.each([false, true])(
	"use-again is finished by running it again, wherever it was cut off (work done: %s)",
	async (worked) => {
		let cuts = 0;
		for (let at = 1; at < 30; at += 1) {
			const h = host();
			Object.assign(h.cut, { at, worked });
			await h.command().catch(() => null);
			if (h.cut.calls < at) break;
			cuts = at;
			const what = `cut at ${h.now().log.at(-1)}`;
			h.cut.at = 0;
			expect(await h.command(), what).toMatchObject({ uuid: U_NEW });
			const state = h.now();
			// this system's key where the start looks for it, the recovery key, and nothing in a spare keyslot
			expect(Object.keys(state.slots), what).toEqual(["0", "1"]);
			expect(state.slots[0], what).toBe(h.ours());
			// and a copy of the header as it is now
			expect(readFileSync(h.header), what).toEqual(standinHeader(state));
		}
		expect(cuts).toBeGreaterThan(8);
	},
);
