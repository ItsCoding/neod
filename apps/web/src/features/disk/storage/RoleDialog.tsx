import { type NasMount, type StorageLayout, shareLabel } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Field, Input, Radio } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import {
	labelError,
	nextLayout,
	roleHolder,
	roleOf,
	type ShareRole,
} from "./layout-edit";
import { LAYOUT_KEY, MOUNTS_KEY, sourceOf, WHERE_KEY } from "./queries";

const OPTIONS: { value: ShareRole | null; title: string; desc: string }[] = [
	{
		value: null,
		title: "None",
		desc: "Neither neod's folders nor your files are kept on this share.",
	},
	{
		value: "neod",
		title: "neod's share",
		desc: "Each server keeps its backups, machine images and ISO images in a folder of its own here.",
	},
	{
		value: "home",
		title: "Home share",
		desc: "Your files on the NAS, the same on every server. Not linked into your home folder.",
	},
];

/**
 * Gives a NAS share its role (neod's share, Home share, or none) and its display name. The mount name stays as it is. Taking a
 * role another share holds moves it, after a confirm; no folder is copied or moved by that.
 */
export function RoleDialog({
	mount,
	layout,
	onClose,
}: {
	mount: NasMount;
	layout: StorageLayout;
	onClose: () => void;
}) {
	const name = mount.spec.name;
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [role, setRole] = useState<ShareRole | null>(roleOf(layout, name));
	const [label, setLabel] = useState(layout.labels[name] ?? "");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [askMove, setAskMove] = useState(false);

	const problem = labelError(label);
	const holder = role === null ? null : roleHolder(layout, role, name);
	const holderLabel = holder === null ? "" : shareLabel(layout, holder);

	const write = async () => {
		setBusy(true);
		setError(undefined);
		const next = nextLayout(layout, name, role, label);
		try {
			await retryAfterConfirm(() => trpcClient.storage.layout.set.mutate(next));
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: LAYOUT_KEY }),
				queryClient.invalidateQueries({ queryKey: WHERE_KEY }),
				queryClient.invalidateQueries({ queryKey: MOUNTS_KEY }),
			]);
			toast(`Saved ${shareLabel(next, name)}`, {
				kind: "success",
				duration: 2000,
			});
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setBusy(false);
		}
	};

	const save = () => {
		// A role that is held by another share moves; the owner confirms that first.
		if (holder !== null) setAskMove(true);
		else void write();
	};

	return (
		<>
			<Dialog
				open={!askMove}
				onOpenChange={(open) => !open && onClose()}
				title={`Name and role of ${name}`}
				subtitle={sourceOf(mount)}
				icon="settings"
				size="sm"
				phone="full"
				footer={
					<>
						<Button onClick={onClose}>Cancel</Button>
						<Button
							variant="primary"
							loading={busy}
							disabled={problem !== undefined}
							onClick={save}
						>
							Save
						</Button>
					</>
				}
			>
				<fieldset className="stack-8" aria-label="Role of this share">
					<legend className="t12 dim">Role</legend>
					{OPTIONS.map((option) => (
						<Radio
							key={option.title}
							name="share-role"
							label={option.title}
							desc={option.desc}
							checked={role === option.value}
							onChange={() => setRole(option.value)}
						/>
					))}
				</fieldset>
				<Field
					label="Display name"
					htmlFor="role-label"
					className="mt16"
					help={`Shown in neod instead of "${name}". Empty: "${name}".`}
					error={problem}
				>
					<Input
						id="role-label"
						value={label}
						placeholder={name}
						maxLength={60}
						onChange={(event) => setLabel(event.target.value)}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="Not saved">
						{error}
					</Banner>
				) : null}
			</Dialog>
			{askMove ? (
				<ConfirmDialog
					open
					title={`Move the ${role === "neod" ? "neod's share" : "Home share"} to ${name}?`}
					message={`${holderLabel} holds it now. Only the role moves: nothing is copied or moved on the NAS, and the folders that are already there stay on ${holderLabel}.`}
					confirmLabel="Move the role"
					onConfirm={async () => {
						setAskMove(false);
						await write();
					}}
					onOpenChange={(open) => {
						if (!open) setAskMove(false);
					}}
				/>
			) : null}
		</>
	);
}
