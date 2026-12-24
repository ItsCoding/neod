// Before a column changes its type: what would be lost, asked from the server. Nothing changes before the yes, and the
// yes counts only for the list that was shown: should the values be others by then, the new list is shown first.
import type { DbColumn, DbCommand, NotesDbTypePlan } from "@neo/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { errorText } from "@/lib/errors";
import { typeChangeWords } from "./columns";

/** What the plan says is lost; the ids of new choices differ from plan to plan and are not part of it. */
const said = (plan: NotesDbTypePlan) =>
	JSON.stringify([plan.filled, plan.lostCount, plan.lost]);

export function TypeChangeDialog({
	column,
	to,
	rev,
	saving,
	gone,
	offline,
	plan: ask,
	onApply,
	onClose,
}: {
	/** As it was last seen. */
	column: DbColumn;
	to: string;
	/** The revision of the database: a new one means the list may be another. */
	rev: number;
	/** Own changes still on their way, which the server has to have first. */
	saving: boolean;
	gone: string | null;
	offline: boolean;
	plan(): Promise<NotesDbTypePlan>;
	onApply(command: DbCommand): void;
	onClose(): void;
}) {
	const [plan, setPlan] = useState<NotesDbTypePlan | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [other, setOther] = useState(false);
	const [busy, setBusy] = useState(false);
	const shown = useRef<NotesDbTypePlan | null>(null);
	const latest = useRef(ask);
	latest.current = ask;
	const reads = useRef(0);

	const take = useCallback((next: NotesDbTypePlan) => {
		if (shown.current && said(shown.current) !== said(next)) setOther(true);
		shown.current = next;
		setPlan(next);
		setError(null);
	}, []);

	const read = useCallback(async () => {
		const at = ++reads.current;
		try {
			const next = await latest.current();
			if (at === reads.current) take(next);
		} catch (cause) {
			if (at === reads.current) setError(errorText(cause));
		}
	}, [take]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new revision asks again
	useEffect(() => {
		if (!saving && !gone && !offline) void read();
	}, [rev, saving, gone, offline, read]);

	const confirm = async () => {
		setBusy(true);
		try {
			const before = shown.current;
			const next = await latest.current();
			if (before && said(before) === said(next)) {
				onApply({ op: "column.changeType", column: column.id, to: next.to });
				onClose();
			} else take(next);
		} catch (cause) {
			setError(errorText(cause));
		}
		setBusy(false);
	};

	const words = typeChangeWords(
		column.name,
		column.type,
		to,
		plan ?? { lost: [], lostCount: 0, filled: 0 },
	);
	const stopped =
		gone ??
		(offline
			? "You are offline. Nothing can be changed until the connection is back."
			: null);

	return (
		<Dialog
			footer={
				<>
					<Button data-autofocus onClick={onClose} variant="primary">
						Cancel
					</Button>
					{plan && !stopped ? (
						<Button
							loading={busy}
							onClick={() => void confirm()}
							variant={words.loses ? "danger" : "secondary"}
						>
							{words.confirm}
						</Button>
					) : null}
				</>
			}
			icon={words.loses ? "alert-triangle" : "info"}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			open
			size="sm"
			subtitle={plan ? words.subtitle : "Looking at the values…"}
			title={words.title}
			tone={words.loses ? "bad" : undefined}
		>
			{stopped ? (
				<p className="err" role="alert">
					{stopped} Nothing was changed.
				</p>
			) : error ? (
				<Banner kind="error" title="Not done">
					{error}
				</Banner>
			) : !plan ? (
				<Skeleton kind="rows" lines={3} />
			) : (
				<>
					{other ? (
						<p className="db-changed" role="status">
							Values were changed meanwhile. This is the new list.
						</p>
					) : null}
					{plan.lost.length ? (
						<ul className="db-loss">
							{plan.lost.map((loss) => (
								<li key={loss.entryId}>
									<span className="truncate">{loss.title}</span>
									<span>
										{loss.before} → {loss.after || "empty"}
									</span>
								</li>
							))}
						</ul>
					) : null}
					{words.more > 0 ? (
						<p className="dim t12">
							And {words.more.toLocaleString("en-GB")} more.
						</p>
					) : null}
					<p className="dim t12 db-kept">
						The old values are kept: Undo brings the column back as it was.
					</p>
				</>
			)}
		</Dialog>
	);
}
