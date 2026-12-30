import {
	JournalBoots,
	JournalPage,
	OpsBoxInput,
	OpsJournalReadInput,
} from "@neo/shared";
import { router } from "../../trpc.js";
import { opsOf, ownerProcedure } from "./common.js";

/** The page asks `read` for itself, not together with other calls: a search takes seconds. */
export const journalRouter = router({
	read: ownerProcedure
		.input(OpsJournalReadInput)
		.output(JournalPage)
		.query(({ ctx, input, signal }) =>
			opsOf(ctx).journal.read(input.box, input.read, signal),
		),

	boots: ownerProcedure
		.input(OpsBoxInput)
		.output(JournalBoots)
		.query(({ ctx, input, signal }) =>
			opsOf(ctx).journal.boots(input.box, signal),
		),
});
