import { type ImageRef, isNasPool } from "@neo/shared";
import { isLinkRefusal } from "./plain-image.js";

// The look at the discs of a machine that starts. A start is often nobody's click (after an update, after a move), and libvirt and QEMU open
// the file with rights of their own, so what neod cannot see is no reason to leave a machine off: only a link that was really seen is.

/** For all drives together. */
const LOOK_MS = 5000;

export interface DiscLookHooks {
	/** Whether the share of the ISO folder is known not to answer: then nobody waits for it. */
	shareSilent?(): boolean | Promise<boolean>;
	/** Says what could not be looked at. */
	log?(text: string): void;
}

/** Throws the refusal of a disc that is a link, or lies below one. Everything else is said in the log, at the latest after five seconds. */
export async function refuseLinkedDiscs(o: {
	machine: string;
	discs: () => Promise<readonly (ImageRef | null)[]>;
	look: (disc: ImageRef) => Promise<unknown>;
	hooks: DiscLookHooks;
}): Promise<void> {
	let over = false;
	const say = (why: string): void => {
		if (over) return;
		const text = `${o.machine} starts without a look at its discs: ${why}`;
		if (o.hooks.log) o.hooks.log(text);
		else console.warn(text);
	};
	const whyOf = (error: unknown): string =>
		error instanceof Error ? error.message : String(error);

	const looking = (async () => {
		let discs = (await o.discs()).filter((d) => d !== null);
		if (
			discs.some((d) => isNasPool(d.pool)) &&
			(await o.hooks.shareSilent?.())
		) {
			say("the share does not answer");
			discs = discs.filter((d) => !isNasPool(d.pool));
		}
		// side by side: a drive that hangs must not hide a link in the next one
		await Promise.all(
			discs.map((disc) =>
				o.look(disc).catch((error: unknown) => {
					if (isLinkRefusal(error)) throw error;
					say(whyOf(error));
				}),
			),
		);
	})().catch((error: unknown) => {
		if (isLinkRefusal(error)) throw error;
		say(whyOf(error));
	});

	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			say(`they could not be looked at within ${LOOK_MS / 1000} seconds`);
			resolve();
		}, LOOK_MS);
	});
	try {
		await Promise.race([looking, limit]);
	} finally {
		over = true;
		clearTimeout(timer);
	}
}
