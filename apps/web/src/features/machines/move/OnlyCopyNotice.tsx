import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";
import { useOriginals } from "./queries";

/** What of a machine can say that there is an original, and what of its state goes with it. */
export interface CopyFacts {
	id: string;
	/** The box the machine is on ("local" is this server). */
	box: string;
	tpm: boolean;
	firmware: string;
	/** The server's word that a move keeps an original of this machine. */
	keptOriginal?: boolean;
}

/** Why an action that loses the machine's state waits. */
export const STILL_LOOKING =
	"neod is still looking whether this is the only copy";

/**
 * What is known about an original of this machine before the machine is deleted or restored over. With one box and a machine that was
 * never moved nothing is asked and nothing waits. `ask` is false where nothing of the state is lost (a restore that keeps it).
 */
export function useOnlyCopy(machine: CopyFacts | undefined, ask = true) {
	const boxes = useMachineBoxes(machine !== undefined && ask);
	// what would be lost with the machine; a machine with neither has nothing that could be the only one
	const state = !machine
		? null
		: machine.tpm
			? "TPM state"
			: machine.firmware !== "bios"
				? "UEFI variables"
				: null;
	// a machine of another box, or one the server knows an original of, says so also where the boxes may not be read
	const enabled =
		machine !== undefined &&
		(boxes.multi || machine.box !== "local" || machine.keptOriginal === true);
	const originals = useOriginals(enabled);
	const original = originals.data?.find((o) => o.uuid === machine?.id);
	const kept = original?.state === "kept" && original.toBox === machine?.box;
	const asking = ask && enabled && state !== null;
	const only = useQuery({
		queryKey: ["machines", "onlyOnCopy", machine?.id],
		queryFn: () =>
			trpcClient.machines.originalOnlyOnCopy.query({
				uuid: machine?.id as string,
			}),
		enabled: asking && kept,
		retry: false,
		// asked anew each time: the files of the first box can fail any day
		gcTime: 0,
	});
	return {
		state,
		original,
		kept,
		only,
		/** The name of the box the copy is on. */
		toName: (original && boxes.byId.get(original.toBox)?.name) ?? "its box",
		/** The name of the box the original is on. */
		fromName:
			(original && boxes.byId.get(original.fromBox)?.name) ?? "the other box",
		/** The originals could not be read: nobody knows whether this is a copy. */
		unread: asking && !originals.data && originals.isError,
		waiting: asking && (originals.isPending || (kept && only.isPending)),
		asking,
	};
}

/**
 * Before the copy of a moved machine is deleted or restored over: whether it holds the only TPM state (or UEFI variables) the machine
 * has left. The server answers "nothing" while a move is open, whatever is on the boxes, so an open move is said in its place. What
 * cannot be read is said too: the typed name then stands for the owner's own look.
 */
export function OnlyCopyNotice({
	machine,
	what,
}: {
	machine: CopyFacts;
	what: "delete" | "restore over";
}) {
	const copy = useOnlyCopy(machine);
	const { state, original, kept, only, fromName, toName } = copy;
	if (!copy.asking) return null;
	const anyway = `Type its name only if you want to ${what} it anyway.`;
	if (copy.unread)
		return (
			<Banner kind="warn">
				neod could not look whether this machine holds the only copy of its{" "}
				{state}. {anyway}
			</Banner>
		);
	if (copy.waiting && !kept)
		return (
			<p className="dim t12" role="status">
				Looking whether this is the only copy…
			</p>
		);
	if (original && original.state !== "kept")
		return (
			<Banner
				kind="warn"
				title={
					original.state === "deleting"
						? "The original of this machine is being deleted"
						: "A move of this machine is still open"
				}
			>
				{original.state === "deleting"
					? "neod"
					: "It is not finished, and neod"}{" "}
				cannot say now whether this machine holds the only {state}.
			</Banner>
		);
	if (!kept) return null;
	if (only.isPending)
		return (
			<p className="dim t12" role="status">
				Looking at the original's {state} on {fromName}…
			</p>
		);
	if (only.isError)
		return (
			<Banner kind="warn">
				neod could not look whether the original on {fromName} still has this
				machine's {state}. {anyway}
			</Banner>
		);
	const tpm = only.data.kinds.includes("tpm");
	const nvram = only.data.kinds.includes("nvram");
	if (!tpm && !nvram) return null;
	const said = (kinds: readonly string[]) =>
		[
			...(kinds.includes("tpm") ? ["TPM state"] : []),
			...(kinds.includes("nvram") ? ["UEFI variables"] : []),
		].join(" and ");
	const both = said(only.data.kinds);
	// what the original was seen to lack, and what neod cannot tell, are said apart
	const { unsure } = only.data;
	const lost = said(only.data.kinds.filter((kind) => !unsure.includes(kind)));
	return (
		<Banner kind={tpm ? "error" : "warn"}>
			{lost
				? `The original on ${fromName} no longer has this machine's ${lost}. `
				: ""}
			{unsure.length > 0
				? `neod cannot tell whether the original on ${fromName} still has this machine's ${said(unsure)}. `
				: ""}
			{what === "restore over"
				? // a restore keeps what it replaces; only a delete (the owner's order) takes it
					`If you restore over this copy, its ${both} ${tpm && !nvram ? "is" : "are"} replaced by the backup's. neod keeps ${tpm && !nvram ? "the one" : "the ones"} it has now on ${toName}, in /var/lib/libvirt/neo-firmware.`
				: `If you delete this copy, ${
						!tpm
							? "they are gone for good, with its boot entries and any Secure Boot keys of its own."
							: nvram
								? "both are gone for good; a disk encrypted with the TPM state then needs its recovery key."
								: "the TPM state is gone for good; a disk encrypted with it then needs its recovery key."
					}`}
		</Banner>
	);
}
