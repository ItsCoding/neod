import type { BridgeInbox } from "./inbox.js";

/**
 * A message that waits (queued, held while Claude works, or in the mod's hands) needs the machine's link: the bridge socket is
 * forwarded over it and the mod polls through it. A chat view keeps the link open while somebody watches; this keeps it open for
 * the messages themselves, up to the owner's 30 minutes, so that a held message is still delivered after the phone went to sleep.
 */
export function holdLinksWhileOpen(
	inbox: BridgeInbox,
	hub: { acquire: (target: string) => () => void },
): () => void {
	const held = new Map<string, () => void>();
	const reconcile = (target: string) => {
		const open = inbox.hasOpen(target);
		const release = held.get(target);
		if (open && !release) held.set(target, hub.acquire(target));
		else if (!open && release) {
			held.delete(target);
			release();
		}
	};
	const off = inbox.onChange((key) => {
		reconcile(key.target);
	});
	return () => {
		off();
		for (const release of held.values()) release();
		held.clear();
	};
}
