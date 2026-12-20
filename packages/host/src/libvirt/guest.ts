import type { Duplex } from "node:stream";
import type { Keymap } from "@neo/shared";
import type { VmDriver } from "../ports.js";
import { createGuestAgent } from "../real/guest-agent.js";
import { compileInput, connectRfb, sendInput } from "../real/rfb-input.js";
import { type Domains, domainRef } from "./domains.js";
import type { Virsh } from "./virsh.js";

type GuestMethods = Pick<
	VmDriver,
	"input" | "screenSize" | "guestExec" | "guestFileRead" | "guestFileWrite"
>;

/**
 * A machine with no `keymap` attribute on its `<graphics>` is typed for as en-us: that is what QEMU maps keysyms with
 * when it is not told otherwise, and the modifiers the client holds have to match QEMU's keymap, not the guest's.
 */
const DEFAULT_KEYMAP: Keymap = "en-us";

export interface GuestOptions {
	connect?: (socketPath: string) => Duplex;
	inputDelayMs?: number;
}

/**
 * The Assistant's way into a running machine (A4): keys and pointer over the VNC socket, the screen size, and commands and
 * files through the guest agent. None of these changes the domain, so they are plain calls, not queued operations.
 */
export function createGuest(
	virsh: Virsh,
	domains: Domains,
	consoleSocket: VmDriver["consoleSocket"],
	options: GuestOptions = {},
): GuestMethods {
	const agent = createGuestAgent(virsh);

	return {
		async input(name, events, opts = {}) {
			await domainRef(virsh, name);
			const definition = await domains.definitionOf(name);
			// No attribute: QEMU's default. An attribute neo does not know: null, so text is refused (named keys still go).
			const keymap =
				definition.keymap ??
				(definition.keymapAttr === null ? DEFAULT_KEYMAP : null);
			// Everything is checked before the machine is touched: a bad character must not leave half a sentence typed.
			compileInput(events, keymap);
			if (events.length === 0) return;
			const path = await consoleSocket(name);
			const client = await connectRfb(path, {
				connect: options.connect,
				signal: opts.signal,
			});
			try {
				await sendInput(client, events, {
					keymap,
					keyDelayMs: options.inputDelayMs,
					signal: opts.signal,
				});
			} finally {
				await client.close();
			}
		},

		async screenSize(name) {
			const path = await consoleSocket(name);
			const client = await connectRfb(path, { connect: options.connect });
			try {
				return { width: client.width, height: client.height };
			} finally {
				await client.close();
			}
		},

		async guestExec(name, req, opts) {
			return agent.exec(await domainRef(virsh, name), req, opts);
		},

		async guestFileRead(name, path, maxBytes, opts) {
			return agent.readFile(await domainRef(virsh, name), path, maxBytes, opts);
		},

		async guestFileWrite(name, path, data, mode, opts) {
			return agent.writeFile(
				await domainRef(virsh, name),
				path,
				data,
				mode,
				opts,
			);
		},
	};
}
