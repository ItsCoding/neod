import {
	MOUNT_ROOT,
	type MountPurpose,
	type NasMount,
	type NfsMountState,
	type NfsVersion,
} from "@neo/shared";
import type { InUseCheck } from "../storage/service.js";
import type { NasStorage } from "./nas.js";

// Tests only: a NAS storage whose shares have scripted states (a fake for 2c's StorageService in unit tests).

export interface FakeShare {
	name: string;
	state?: NfsMountState;
	purposes?: MountPurpose[];
	version?: NfsVersion;
	readOnly?: boolean;
	server?: string;
	export?: string;
}

export interface FakeNas extends NasStorage {
	/** Changes the state of a share; a share that turns `mounted` is announced to the `onChange` listeners. */
	set(name: string, state: NfsMountState): void;
	/** Names `ensureMounted` was called for. */
	ensured: string[];
	/** When true, `ensureMounted` mounts the share (a helper that works). */
	mountOnEnsure: boolean;
}

const statusOf = (name: string, state: NfsMountState): NasMount["status"] => ({
	name,
	state,
	since: null,
	message: null,
	freeBytes: null,
	sizeBytes: null,
});

export function fakeNas(shares: FakeShare[], root = MOUNT_ROOT): FakeNas {
	const rows: NasMount[] = shares.map((s) => ({
		spec: {
			name: s.name,
			server: s.server ?? "192.168.1.20",
			export: s.export ?? "/volume1/neo",
			version: s.version ?? "3",
			readOnly: s.readOnly ?? false,
		},
		purposes: s.purposes ?? ["docker"],
		status: statusOf(s.name, s.state ?? "mounted"),
	}));
	const listeners = new Set<(m: NasMount) => void>();
	const users: InUseCheck[] = [];
	const find = (name: string) => rows.find((r) => r.spec.name === name);
	const set = (name: string, state: NfsMountState) => {
		const row = find(name);
		if (!row) throw new Error(`no share ${name}`);
		row.status = statusOf(name, state);
		if (state === "mounted") for (const l of listeners) l(structuredClone(row));
	};
	const fake: FakeNas = {
		ensured: [],
		mountOnEnsure: false,
		set,
		async list() {
			return structuredClone(rows);
		},
		pathOf(name, rel = "") {
			return rel === "" ? `${root}/${name}` : `${root}/${name}/${rel}`;
		},
		async ensureMounted(name) {
			fake.ensured.push(name);
			if (fake.mountOnEnsure) set(name, "mounted");
			if (find(name)?.status.state !== "mounted")
				throw new Error(`The NAS share ${name} is not mounted`);
		},
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		registerUser(check) {
			users.push(check);
			return () => {
				users.splice(users.indexOf(check), 1);
			};
		},
		async inUse(name) {
			return (await Promise.all(users.map((u) => u(name)))).flat();
		},
	};
	return fake;
}
