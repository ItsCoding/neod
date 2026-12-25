import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { memoryKeys, useCountNo } from "./queries";

// Whether neod counts the tokens of folders answered No. Switching it off works at once; what was counted until then stays
// unless the owner says to delete it.

export function CountNoSwitch() {
	const on = useCountNo().data?.on;
	const queryClient = useQueryClient();
	const toast = useToast();
	const [asking, setAsking] = useState(false);
	const [busy, setBusy] = useState(false);
	if (on === undefined) return null;

	const call = async (what: () => Promise<unknown>) => {
		try {
			await what();
			return true;
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
			return false;
		} finally {
			void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
		}
	};
	const set = async (next: boolean) => {
		queryClient.setQueryData(memoryKeys.countNo, { on: next });
		const saved = await call(() =>
			trpcClient.memory.usage.setCountNo.mutate({ on: next }),
		);
		if (saved && !next) setAsking(true);
	};
	const remove = async () => {
		setBusy(true);
		if (await call(() => trpcClient.memory.usage.deleteCounts.mutate()))
			setAsking(false);
		setBusy(false);
	};

	return (
		<>
			<Switch
				label="Count tokens of folders you answered No"
				desc="Sums per hour and model of each computer. No folder, no name, no path, no content. Folders you have not answered send no counts."
				checked={on}
				onChange={(event) => void set(event.target.checked)}
			/>
			{asking ? (
				<Dialog
					open
					onOpenChange={(open) => !open && !busy && setAsking(false)}
					icon="trash"
					title="Delete what was counted?"
					size="sm"
					footer={
						<>
							<Button onClick={() => setAsking(false)} disabled={busy}>
								Keep them
							</Button>
							<Button variant="danger" loading={busy} onClick={remove}>
								Delete the counts
							</Button>
						</>
					}
				>
					<p className="mm-p">Counting has stopped. Delete what was counted?</p>
				</Dialog>
			) : null}
		</>
	);
}
