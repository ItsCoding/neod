import { SELF_THING_ID, THING_KINDS, type ThingKind } from "@neo/shared";
import type { IconName } from "@/components/icons";

export const THING_INFO: Record<
	ThingKind,
	{ label: string; plural: string; icon: IconName }
> = {
	machine: { label: "Machine", plural: "Machines", icon: "monitor" },
	stack: { label: "Stack", plural: "Stacks", icon: "layers" },
	container: { label: "Container", plural: "Containers", icon: "container" },
	share: { label: "Share", plural: "Shares", icon: "folder" },
	backup: { label: "Backup", plural: "Backups", icon: "archive" },
	server: { label: "Saved server", plural: "Saved servers", icon: "server" },
};

export const isSelf = (ref: { kind: ThingKind; id: string }) =>
	ref.kind === "machine" && ref.id === SELF_THING_ID;

/** "Choose a stack", "Choose a thing". */
export function chooseWords(kinds: readonly ThingKind[] | undefined): string {
	const [only] = kinds ?? [];
	return kinds?.length === 1 && only
		? `Choose a ${THING_INFO[only].label.toLowerCase()}`
		: "Choose a thing";
}

/** "Stacks and containers", for a line about kinds that are not shown. */
export function kindList(kinds: readonly ThingKind[]): string {
	const words = THING_KINDS.filter((k) => kinds.includes(k)).map((k, i) =>
		i ? THING_INFO[k].plural.toLowerCase() : THING_INFO[k].plural,
	);
	const last = words.pop();
	return words.length ? `${words.join(", ")} and ${last}` : (last ?? "");
}
