import type { MountChoice } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import { useMounts } from "./queries";

const SELECTION = "stack-backup-selection" as const;

/**
 * What the safety copy of a stack covers: its volumes and its project folder. The stack's own backup selection is
 * preselected while the value is `stack-backup-selection`; a bind mount outside the project folder cannot be backed up.
 */
export function MountPicker({
	itemId,
	value,
	onChange,
}: {
	itemId: string;
	value: MountChoice;
	onChange: (next: MountChoice) => void;
}) {
	const mounts = useMounts(itemId, true);
	if (mounts.isError)
		return (
			<Banner kind="warn" title="Could not read the mounts of this stack">
				{errorText(mounts.error)}
			</Banner>
		);
	if (!mounts.data) return <Skeleton lines={2} />;
	const { backup, mounts: list } = mounts.data;
	const usesSelection = value === SELECTION;
	const chosen = (id: string, backupable: boolean, inSelection: boolean) =>
		backupable &&
		(usesSelection ? inSelection : (value as string[]).includes(id));
	/** The mounts that are checked now, in the order of the list. */
	const checkedNow = () =>
		list
			.filter((m) => chosen(m.id, m.backupable, m.inSelection))
			.map((m) => m.id);
	const toggle = (id: string, on: boolean) => {
		const now = checkedNow();
		const next = on ? [...now, id] : now.filter((x) => x !== id);
		onChange(
			list.map((m) => m.id).filter((x) => next.includes(x)) as MountChoice,
		);
	};
	return (
		<div className="stack-8" data-testid="au-mounts">
			{backup.ok ? null : (
				<p className="help">
					A backup cannot start now: {backup.reason}. A run would be held until
					it can.
				</p>
			)}
			<Checkbox
				label="Use the stack's backup selection"
				checked={usesSelection}
				onChange={(e) =>
					onChange(e.target.checked ? SELECTION : (checkedNow() as MountChoice))
				}
			/>
			{list.length === 0 ? (
				// With backups off the router sends no mounts at all; the reason above says why.
				backup.ok ? (
					<p className="help">This stack has no volumes or project folder.</p>
				) : null
			) : (
				<div className="au-mounts stack-8">
					{list.map((m) => (
						<Checkbox
							key={m.id}
							label={m.label}
							{...(m.backupable ? {} : { desc: "Cannot be backed up" })}
							checked={chosen(m.id, m.backupable, m.inSelection)}
							disabled={!m.backupable}
							onChange={(e) => toggle(m.id, e.target.checked)}
						/>
					))}
				</div>
			)}
		</div>
	);
}
