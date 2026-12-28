import type { BackupItemView, ItemConfig, RestorePointView } from "@neo/shared";
import type { MachineFacts, RestoreDraft } from "./model";

/** What the steps of the sheet know besides the draft: the item's restore points and configuration, the machine, and what blocks. */
export type RestoreContext = {
	points: RestorePointView[];
	pointsPending: boolean;
	pointsError: string | null;
	config: ItemConfig | undefined;
	machine: MachineFacts | undefined;
	/** The share of the repository is not mounted: the reason, or null. */
	blocker: string | null;
	/** Why "over the machine" is not possible, or null. */
	overBlock: string | null;
	/** The pools that can hold the restored disks; the choice is shown only with more than one. */
	pools: readonly string[];
	/** This server has a data disk, so a disk of a machine can go back to one. */
	dataDisks?: boolean;
	zone: string | undefined;
	/** The boxes a new machine can be made on besides this server, when the owner may see them (none: no choice is offered). */
	boxes: readonly { id: string; name: string }[];
	/** What the owner named this server; absent while it has no name of its own (then: "This server"). */
	serverName?: string;
	/** The files picked in Browse, when the sheet was opened from there. */
	paths: readonly string[];
};

export type StepProps = {
	item: BackupItemView;
	draft: RestoreDraft;
	update: (patch: Partial<RestoreDraft>) => void;
	ctx: RestoreContext;
};
