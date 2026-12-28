import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { memoryKeys } from "./queries";

/** Runs a change of facts, says how it ended, and reads them again. */
export function useFactChange() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const run = async (
		change: () => Promise<unknown>,
		said?: { title: string; sub?: string },
	) => {
		setBusy(true);
		try {
			await change();
			if (said)
				toast(said.title, {
					kind: "success",
					...(said.sub ? { sub: said.sub } : {}),
				});
			return true;
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
			return false;
		} finally {
			setBusy(false);
			void queryClient.invalidateQueries({ queryKey: memoryKeys.factLists });
			void queryClient.invalidateQueries({ queryKey: ["memory", "fact"] });
			void queryClient.invalidateQueries({ queryKey: ["memory", "told"] });
			void queryClient.invalidateQueries({ queryKey: ["memory", "topics"] });
		}
	};
	return { busy, run };
}
