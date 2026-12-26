import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { place } from "@/lib/words";
import {
	cleanDeviceLabel,
	getDeviceLabel,
	guessDeviceLabel,
	MAX_LABEL_LENGTH,
	setDeviceLabel,
} from "./device";
import { useNotesApi, useNotesShares } from "./queries";
import { ReminderSettings } from "./ReminderSettings";
import { VersionSettings } from "./versions/VersionSettings";

const LOCAL = "";

/** The name shown next to this browser's cursor, and where the notes keep their files and JSON backup. */
export function SettingsDialog({
	onClose,
	onLabel,
	readOnly = false,
}: {
	/** The person may only view Notes. */
	readOnly?: boolean;
	onClose: () => void;
	/** Told when the device name was saved, so the open page can introduce itself under the new name. */
	onLabel: (label: string) => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			size="md"
			title="Notes settings"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<div className="stack-16">
				<DeviceName onLabel={onLabel} />
				<StorageChoice />
				<VersionSettings readOnly={readOnly} />
				<ReminderSettings readOnly={readOnly} />
			</div>
		</Dialog>
	);
}

function DeviceName({ onLabel }: { onLabel: (label: string) => void }) {
	const toast = useToast();
	const stored = getDeviceLabel();
	const [value, setValue] = useState(stored);
	const cleaned = cleanDeviceLabel(value);
	const effective = cleaned === "" ? guessDeviceLabel() : cleaned;

	const save = () => {
		setDeviceLabel(cleaned);
		setValue(effective);
		onLabel(effective);
		toast("Name saved", { kind: "success" });
	};

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<Field
				help="Shown to your other devices next to your cursor and in the list of who has the page open. Kept in this browser. Empty goes back to the automatic name."
				htmlFor="nt-device-label"
				label="Name shown next to your cursor"
			>
				<div className="row g8">
					<div className="grow">
						<Input
							autoComplete="off"
							id="nt-device-label"
							maxLength={MAX_LABEL_LENGTH * 2}
							onChange={(event) => setValue(event.target.value)}
							placeholder={guessDeviceLabel()}
							value={value}
						/>
					</div>
					<Button disabled={effective === stored} type="submit">
						Save
					</Button>
				</div>
			</Field>
		</form>
	);
}

function StorageChoice() {
	const api = useNotesApi();
	const toast = useToast();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const shares = useNotesShares(true);
	const [choice, setChoice] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	if (shares.isPending) return <Skeleton lines={2} />;
	if (shares.isLoadingError) {
		return (
			<Banner kind="error" title="Could not read the storage">
				{errorText(shares.error)}
			</Banner>
		);
	}

	const chosen = shares.data.chosen ?? LOCAL;
	const picked = choice ?? chosen;
	const options = [
		{ value: LOCAL, label: "The host's data folder (no NAS)" },
		...shares.data.shares.map((share) => ({
			value: share.name,
			label: share.mounted ? share.name : `${share.name} (not mounted now)`,
		})),
	];

	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				api.chooseShare({ share: picked === LOCAL ? null : picked }),
			);
			setChoice(undefined);
			await queryClient.invalidateQueries({ queryKey: ["notes"] });
			toast(
				picked === LOCAL
					? "Notes now keep their files on the host"
					: `Notes now keep their files on ${picked}`,
				{ kind: "success" },
			);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<Field
				help="Where attachments and the JSON backup of every page are kept. A NAS share keeps them off the host's disk. Files already stored are not moved, so the share cannot be changed once a page has attachments. Needs your password."
				htmlFor="nt-storage"
				label="Storage"
			>
				<div className="row g8">
					<div className="grow">
						<Select
							id="nt-storage"
							onChange={(event) => setChoice(event.target.value)}
							options={options}
							value={picked}
						/>
					</div>
					<Button
						disabled={picked === chosen}
						loading={busy}
						type="submit"
						variant="primary"
					>
						Use this
					</Button>
				</div>
			</Field>
			{shares.data.shares.length === 0 ? (
				<p className="dim t11 mt8">
					No NAS share is set up yet. Add one under{" "}
					<NavLink href="/disk/nas">{place("Disk", "NAS shares")}</NavLink>, and
					it shows up here.
				</p>
			) : null}
			{error ? (
				<div className="err" role="alert">
					{error}
				</div>
			) : null}
		</form>
	);
}
