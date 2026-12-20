// The marker files that switch the gates of sleeping routes (gateway/caddy-sleep.ts): one empty file per route whose
// stack is going to sleep, asleep or waking. Caddy checks for the file on every request of the route; neo writes it
// before it stops the stack and removes it once the app answers, so a sleep or a wake never changes Caddy's
// configuration. The folder is in the gateway's setgid directory, so it belongs to Caddy's group.
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { markerName } from "../gateway/caddy-sleep.js";

export class Markers {
	constructor(private readonly dir: string) {}

	/**
	 * Makes the folder hold exactly the markers of `slots`. False when a file could not be written or removed: the
	 * caller must not go on with a sleep that would leave the stack without its gate.
	 */
	sync(slots: ReadonlySet<string>): boolean {
		const wanted = new Set([...slots].map(markerName));
		try {
			// No setgid bit in either call: neo's unit has RestrictSUIDSGID=yes, which refuses a mode with the bit (EPERM),
			// and chmod 0750 also clears a setgid bit a folder got from its parent. The folder takes the group of the
			// gateway's folder (setgid, neo-caddy) at creation, and Caddy only needs to search it to find a marker.
			mkdirSync(this.dir, { recursive: true, mode: 0o750 });
			chmodSync(this.dir, 0o750); // the unit's UMask 0077 made the folder 0700
			const present = new Set(readdirSync(this.dir));
			let ok = true;
			for (const name of present)
				if (!wanted.has(name))
					try {
						unlinkSync(join(this.dir, name));
					} catch {
						ok = false;
					}
			for (const name of wanted)
				try {
					const file = join(this.dir, name);
					if (!present.has(name)) writeFileSync(file, "");
					// Caddy's file matcher opens the file as neo-caddy. The unit's UMask 0077 turns a created file into 0600, and
					// a file of the group neo is no use to it either: the marker is empty, the 0750 folder keeps others out.
					// Also for a marker an earlier release made as 0600.
					chmodSync(file, 0o644);
				} catch {
					ok = false;
				}
			return ok;
		} catch {
			return false;
		}
	}

	/** The folder and every marker in it. */
	clear(): void {
		rmSync(this.dir, { recursive: true, force: true });
	}
}
