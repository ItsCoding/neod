import type { DataSlot, MountName } from "@neo/shared";

// Storage gates (3.18, R-B7): a stack may depend on storage that is not always there (a NAS share, a data disk). A gate
// says which of a stack's paths need it, whether it is ready, and tells when it becomes ready. The deploy, the
// start/up/restart actions and the storage watch iterate every registered gate, so another kind of storage registers one
// more and nothing else changes.

export type StackStorageDep =
	| {
			kind: "nas";
			share: MountName;
			/** Only the stack's own folder is on the share: it has to be mounted, whatever it is set up for. */
			folderOnly?: true;
	  }
	/** A data disk, by its place. */
	| { kind: "block"; slot?: DataSlot };

export interface StorageGate {
	/** The dependencies the stack's host paths (bind sources, `device` of local volumes) have on this gate's storage. */
	depsOf(paths: string[]): StackStorageDep[];
	/** `start: false` only looks (the watch must not undo an unmount the owner asked for); the default may start the storage. */
	ready(
		dep: StackStorageDep,
		opts?: { start?: boolean },
	): Promise<{ ok: boolean; message: string | null }>;
	onReady(listener: (dep: StackStorageDep) => void): () => void;
	/**
	 * Why the storage is gone, so that what runs on it has to stop; null while it is there. A gate without it never stops
	 * anything (a stalled NFS mount holds reads and writes itself).
	 */
	lost?(dep: StackStorageDep): Promise<string | null>;
	/** Whether other storage was put at that place after `since`: what waits for the old one is not started on it unasked. */
	newer?(dep: StackStorageDep, since: number): Promise<boolean>;
}

export const depKey = (dep: StackStorageDep): string =>
	dep.kind === "nas"
		? `nas:${dep.share}`
		: dep.slot
			? `block:${dep.slot}`
			: dep.kind;

export interface NotReady {
	dep: StackStorageDep;
	message: string;
}

export class StorageGates {
	private readonly gates = new Map<StackStorageDep["kind"], StorageGate>();

	/** Registers the gate of a kind (the second registration of a kind replaces the first); returns the unregister. */
	register(kind: StackStorageDep["kind"], gate: StorageGate): () => void {
		this.gates.set(kind, gate);
		return () => {
			if (this.gates.get(kind) === gate) this.gates.delete(kind);
		};
	}

	depsOf(paths: string[]): StackStorageDep[] {
		const seen = new Map<string, StackStorageDep>();
		for (const gate of this.gates.values())
			for (const dep of gate.depsOf(paths)) seen.set(depKey(dep), dep);
		return [...seen.values()];
	}

	/** The first dependency that is not ready, or null. A gate that throws counts as not ready. */
	async firstNotReady(
		deps: StackStorageDep[],
		opts: { start?: boolean } = {},
	): Promise<NotReady | null> {
		for (const dep of deps) {
			const gate = this.gates.get(dep.kind);
			if (!gate)
				return { dep, message: `nas-down: no gate for ${depKey(dep)}` };
			let result: { ok: boolean; message: string | null };
			try {
				result = await gate.ready(dep, opts);
			} catch (error) {
				result = {
					ok: false,
					message: error instanceof Error ? error.message : null,
				};
			}
			if (!result.ok)
				return {
					dep,
					message: result.message ?? `nas-down: ${depKey(dep)} is not ready`,
				};
		}
		return null;
	}

	/** The first dependency whose storage is gone, or null. A gate that cannot say counts as still there. */
	async firstLost(deps: StackStorageDep[]): Promise<NotReady | null> {
		for (const dep of deps) {
			const message = await this.gates
				.get(dep.kind)
				?.lost?.(dep)
				.catch(() => null);
			if (message) return { dep, message };
		}
		return null;
	}

	/** The first dependency with other storage at its place than at `since`, or null. */
	async firstNewer(
		deps: StackStorageDep[],
		since: number,
	): Promise<StackStorageDep | null> {
		for (const dep of deps)
			if (await this.gates.get(dep.kind)?.newer?.(dep, since)) return dep;
		return null;
	}

	/** Calls the listener when any gate says a dependency became ready; returns the unsubscribe. */
	onReady(listener: (dep: StackStorageDep) => void): () => void {
		const off = [...this.gates.values()].map((g) => g.onReady(listener));
		return () => {
			for (const stop of off) stop();
		};
	}
}
