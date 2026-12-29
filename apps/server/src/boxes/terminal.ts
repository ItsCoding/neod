import type { ResolvedTerminalTarget, TerminalTargetResolver } from "@neo/host";
import {
	BoxId,
	isServerTarget,
	NeoError,
	type TerminalTarget,
} from "@neo/shared";
import type { SecretStore } from "../secrets/store.js";
import { terminalKeyName } from "./keys.js";
import { mismatchRefusal } from "./mismatch.js";
import type { BoxService } from "./service.js";

// A box as a terminal target. The terminal driver turns a target into an address with a resolver; this one knows the boxes. The target
// id of a box is its id (`box-` and 8 hex digits), the label its name. A box is reached with the terminal key neod made for it (never
// the vault's key and never the control key) and with the host key that was pinned when it was added; the driver refuses anything else.

/** What the resolver needs of the box service. */
export type BoxTerminalSource = Pick<
	BoxService,
	"terminalBoxes" | "terminalLogin"
>;

export class BoxTerminalTargets implements TerminalTargetResolver {
	/** The account of each box's terminal as the box last said it (for the rows of sessions). */
	readonly #users = new Map<string, string>();

	constructor(
		private readonly o: { source: BoxTerminalSource; secrets: SecretStore },
	) {}

	/** Whether the target names a stored box (switched off or not). */
	has(target: string): boolean {
		return this.o.source.terminalBoxes().some((box) => box.id === target);
	}

	/** The account a box's terminal opened as, once it has been resolved. */
	userOf(target: string): string | undefined {
		return this.#users.get(target);
	}

	async resolve(target: string): Promise<ResolvedTerminalTarget> {
		const box = this.o.source.terminalBoxes().find((b) => b.id === target);
		if (!box) throw new NeoError("NOT_FOUND", "There is no such box");
		if (!box.enabled)
			throw new NeoError(
				"CONFLICT",
				`The terminal of ${box.name} is switched off (Settings > Boxes)`,
			);
		if (box.link === "mismatch")
			throw new NeoError("CONFLICT", mismatchRefusal(box));
		if (box.link !== "online")
			throw new NeoError(
				"UNAVAILABLE",
				box.link === "refused"
					? `${box.name} was refused (see Settings > Boxes)`
					: `${box.name} is ${box.link === "connecting" ? "connecting" : "offline"}`,
			);
		const key = this.o.secrets.get(terminalKeyName(box.id))?.reveal();
		if (!key)
			throw new NeoError(
				"UNAVAILABLE",
				`The terminal key for ${box.name} is missing. Remove ${box.name} in Settings > Boxes and add it again`,
			);
		const user = await this.o.source.terminalLogin(box.id);
		this.#users.set(box.id, user);
		return {
			host: box.address,
			port: box.port,
			user,
			hostKeyAlias: null,
			pinned: { privateKey: key, hostKey: box.hostKey },
		};
	}

	async targets(): Promise<TerminalTarget[]> {
		return this.o.source
			.terminalBoxes()
			.filter((box) => box.enabled)
			.map((box) => ({
				id: box.id,
				label: box.name,
				kind: "box" as const,
				state:
					box.link === "online"
						? ("available" as const)
						: ("unreachable" as const),
			}));
	}
}

/** What the resolver needs of the saved ssh servers (`ssh-servers/targets.ts`). */
export type ServerPartOfResolvers = TerminalTargetResolver & {
	has(target: string): boolean;
};

/**
 * The boxes, the saved ssh servers and the machines (VMs) behind one resolver. A target that is a box id goes to the boxes, a
 * server id to the servers; every other name is a machine, and so is an id that no box or server has. Each part may be missing
 * (no machines with the feature off, no boxes with the settings off).
 */
export class TerminalResolvers implements TerminalTargetResolver {
	constructor(
		private readonly machines: TerminalTargetResolver | undefined,
		private readonly boxes: BoxTerminalTargets | undefined,
		private readonly servers?: ServerPartOfResolvers,
	) {}

	#serverOf(target: string): ServerPartOfResolvers | undefined {
		return isServerTarget(target) && this.servers?.has(target)
			? this.servers
			: undefined;
	}

	resolve(target: string): Promise<ResolvedTerminalTarget> {
		if (this.boxes && BoxId.safeParse(target).success && this.boxes.has(target))
			return this.boxes.resolve(target);
		const server = this.#serverOf(target);
		if (server) return server.resolve(target);
		if (this.machines) return this.machines.resolve(target);
		return Promise.reject(
			new NeoError("NOT_FOUND", `No terminal for ${target}`),
		);
	}

	async targets(): Promise<TerminalTarget[]> {
		return [
			...((await this.machines?.targets()) ?? []),
			...((await this.boxes?.targets()) ?? []),
			...((await this.servers?.targets()) ?? []),
		];
	}

	tmuxMissing(target: string): void {
		const server = this.#serverOf(target);
		if (server) server.tmuxMissing?.(target);
		else this.machines?.tmuxMissing?.(target);
	}
}
