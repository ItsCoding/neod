import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";
import { useOriginals } from "./queries";

/**
 * Before the copy of a moved machine is deleted or restored over: whether it holds the only TPM state the machine has left. The
 * server answers "nothing" while a move is open, whatever is on the boxes, so an open move is said in its place.
 */
export function OnlyCopyNotice({
	uuid,
	box,
	what,
}: {
	uuid: string;
	/** The box the machine that is about to lose its state is on. */
	box: string;
	what: "delete" | "restore over";
}) {
	const boxes = useMachineBoxes();
	// a machine of another box says by itself that there is a second one, also where the boxes may not be read here
	const originals = useOriginals(boxes.multi || box !== "local");
	const original = originals.data?.find((o) => o.uuid === uuid);
	const kept = original?.state === "kept" && original.toBox === box;
	const only = useQuery({
		queryKey: ["machines", "onlyOnCopy", uuid],
		queryFn: () => trpcClient.machines.originalOnlyOnCopy.query({ uuid }),
		enabled: kept,
		retry: false,
		// asked anew each time: the files of the first box can fail any day
		gcTime: 0,
	});
	if (original && original.state !== "kept")
		return (
			<Banner kind="warn" title="A move of this machine is still open">
				It is not settled, and neod cannot say now whether this machine holds
				the only TPM state.
			</Banner>
		);
	if (!kept) return null;
	const fromName = boxes.byId.get(original.fromBox)?.name ?? "the other box";
	if (only.isPending)
		return (
			<p className="dim t12" role="status">
				Looking at the original's TPM state on {fromName}…
			</p>
		);
	if (only.isError)
		return (
			<Banner kind="warn">
				neod could not look whether the original on {fromName} still has this
				machine's TPM state.
			</Banner>
		);
	if (!only.data.kinds.includes("tpm")) return null;
	return (
		<Banner kind="error">
			The original on {fromName} no longer has this machine's TPM state. If you{" "}
			{what} this copy, the TPM state is gone for good; a disk encrypted with it
			then needs its recovery key.
		</Banner>
	);
}
