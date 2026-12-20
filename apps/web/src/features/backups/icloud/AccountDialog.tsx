import {
	ICLOUD_ITEM_ID,
	type ICloudContent,
	type ICloudDestination,
	type ICloudView,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	Checkbox,
	CopyField,
	Field,
	Input,
	Select,
	Switch,
} from "@/components/ui/fields";
import { trpcClient } from "@/lib/trpc";
import { itemHref } from "../shell/nav";
import { DestinationField } from "./DestinationField";
import { useICloudCall } from "./queries";

type Account = NonNullable<ICloudView["account"]>;
type Immich = { container: string; port: string; library: string; key: string };

const NEW_CONTENT: ICloudContent = {
	photos: true,
	sharedLibrary: false,
	hidden: false,
	sharedAlbums: false,
	edited: false,
	drive: false,
	driveFolders: [],
};

const PHOTO_PARTS = [
	[
		"sharedLibrary",
		"iCloud Shared Photo Library",
		"The library shared with your family, next to your own.",
	],
	["hidden", "Hidden album", "Kept in a folder of its own, outside Photos."],
	[
		"sharedAlbums",
		"Shared albums",
		"Albums you share or were invited to. Apple keeps reduced copies there.",
	],
	["edited", "Edited versions", "The edited picture next to its original."],
] as const;

/** What neo does not copy; the same is in docs/icloud-backup.md. */
export const NOT_COVERED =
	"Not copied: Messages, Mail, Contacts, Calendars, Notes, iPhone device backups, app data that is not in iCloud Drive, Recently Deleted, and the edit history of a picture.";

function ImmichFields({
	destination,
	value,
	keptKey,
	onChange,
}: {
	destination: ICloudDestination;
	value: Immich;
	/** The server holds a key for this container already. */
	keptKey: boolean;
	onChange: (next: Immich) => void;
}) {
	const targets = useQuery({
		queryKey: ["icloud-immich", destination.share, destination.folder],
		enabled: destination.folder !== "",
		queryFn: () =>
			trpcClient.backups.icloud.immichTargets.query({ destination }),
	});
	const chosen = targets.data?.find((t) => t.container === value.container);
	return (
		<div className="stack-12">
			<p className="bk-help">
				Only an Immich that runs in a container on this host. neod does not open
				its Docker firewall for an Immich elsewhere on the network.
			</p>
			{targets.data?.length === 0 ? (
				<Banner kind="warn" title="No Immich server found on this host">
					Install Immich as a stack in Docker first, or leave this off.
				</Banner>
			) : null}
			<Field label="Immich server container" htmlFor="ic-immich">
				<Select
					id="ic-immich"
					value={value.container}
					onChange={(event) =>
						onChange({ ...value, container: event.target.value })
					}
					options={[
						{ value: "", label: "Choose a container", disabled: true },
						...(targets.data ?? []).map((t) => ({
							value: t.container,
							label: `${t.container} (${t.image})`,
						})),
					]}
				/>
			</Field>
			{chosen && chosen.importPath === null ? (
				<Banner kind="warn" title="Immich cannot see the archive yet">
					Add this line to the volumes of its server in the compose file, then
					deploy the stack again.
					<CopyField value={chosen.volumeLine} />
				</Banner>
			) : null}
			{chosen?.importPath ? (
				<p className="bk-help">
					Immich sees the photos in{" "}
					<code className="mono">{chosen.importPath}</code>.
				</p>
			) : null}
			<div className="grid grid-2">
				<Field label="Port inside the container" htmlFor="ic-immich-port">
					<Input
						id="ic-immich-port"
						inputMode="numeric"
						value={value.port}
						onChange={(event) =>
							onChange({
								...value,
								port: event.target.value.replace(/\D/g, ""),
							})
						}
					/>
				</Field>
				<Field
					label="Immich API key"
					htmlFor="ic-immich-key"
					help={
						keptKey
							? "Leave empty to keep the stored key."
							: "Of an administrator."
					}
				>
					<Input
						id="ic-immich-key"
						type="password"
						autoComplete="new-password"
						value={value.key}
						onChange={(event) =>
							onChange({ ...value, key: event.target.value })
						}
					/>
				</Field>
			</div>
			<Field
				label="External library ID"
				htmlFor="ic-immich-lib"
				optional
				help="Empty: neod finds the library over this folder, or makes it."
			>
				<Input
					id="ic-immich-lib"
					mono
					value={value.library}
					onChange={(event) =>
						onChange({ ...value, library: event.target.value.trim() })
					}
				/>
			</Field>
		</div>
	);
}

/** Connects the Apple ID, or (with `account`) changes what is copied and where. */
export function AccountDialog({
	account,
	onClose,
}: {
	account?: Account;
	onClose: () => void;
}) {
	const go = useGo();
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [content, setContent] = useState(account?.content ?? NEW_CONTENT);
	const [destination, setDestination] = useState<ICloudDestination>(
		account?.destination ?? { share: null, folder: "" },
	);
	const [immich, setImmich] = useState<Immich | null>(
		account?.immich
			? { ...account.immich, port: String(account.immich.port), key: "" }
			: null,
	);
	const [notifyBefore, setNotifyBefore] = useState(
		account?.notifyBefore ?? true,
	);
	const change = (patch: Partial<ICloudContent>) =>
		setContent((c) => ({ ...c, ...patch }));
	const keptKey =
		immich !== null && account?.immich?.container === immich.container;

	const save = useICloudCall(
		async () => {
			const settings = {
				destination,
				content,
				immich:
					immich && content.photos
						? { ...immich, port: Number(immich.port) }
						: null,
				notifyBefore,
			};
			if (account) await trpcClient.backups.icloud.update.mutate(settings);
			else
				await trpcClient.backups.icloud.connect.mutate({
					email,
					password,
					...settings,
				});
		},
		account
			? "Change what is copied from iCloud and where it goes"
			: "Store the Apple ID password and copy that account's iCloud",
	);
	const test = useICloudCall(() => trpcClient.backups.icloud.test.mutate());

	const missing = !destination.folder
		? "Open or make a folder for the archive."
		: !content.photos && !content.drive
			? "Choose Photos or Drive."
			: !account && (!email || !password)
				? "Enter the Apple ID and its password."
				: immich &&
						content.photos &&
						(!immich.container ||
							!Number(immich.port) ||
							(!immich.key && !keptKey))
					? "Choose the Immich server and enter its API key."
					: null;

	const submit = () =>
		save.mutate(undefined, {
			onSuccess: () => {
				if (account) return onClose();
				// the result, and Apple's code when it asks for one, are on the item's page
				test.mutate(undefined, {
					onSettled: () => {
						onClose();
						go(itemHref(ICLOUD_ITEM_ID, "included"));
					},
				});
			},
		});

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !save.isPending && onClose()}
			title={account ? "Change what is copied" : "Connect iCloud"}
			subtitle="A one-way copy: what is deleted in iCloud stays in the archive."
			icon="cloud"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose} disabled={save.isPending}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={save.isPending || test.isPending}
						{...(missing ? { disabledReason: missing } : {})}
						onClick={submit}
					>
						{account ? "Save" : "Connect and test"}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				{account ? null : (
					<>
						<Banner kind="info" title="On the iPhone first">
							Settings › Apple ID › iCloud › Access iCloud Data on the Web must
							be on. With Advanced Data Protection, Apple asks you to approve
							the access on a trusted device.
						</Banner>
						<Field label="Apple ID" htmlFor="ic-email">
							<Input
								id="ic-email"
								type="email"
								value={email}
								onChange={(event) => setEmail(event.target.value)}
							/>
						</Field>
						<Field
							label="Apple ID password"
							htmlFor="ic-password"
							help="Stored sealed with neod's vault key. App-specific passwords do not work here."
						>
							<Input
								id="ic-password"
								type="password"
								autoComplete="new-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
							/>
						</Field>
					</>
				)}
				<Switch
					label="Photos"
					desc="Originals with Live Photo parts, plus album and favorite data"
					checked={content.photos}
					onChange={(event) => change({ photos: event.target.checked })}
				/>
				{content.photos ? (
					<div className="stack-12">
						{PHOTO_PARTS.map(([key, label, desc]) => (
							<Checkbox
								key={key}
								label={label}
								desc={desc}
								checked={content[key]}
								onChange={(event) => change({ [key]: event.target.checked })}
							/>
						))}
					</div>
				) : null}
				<Switch
					label="iCloud Drive"
					desc="Everything, or the folders you pick after the first test"
					checked={content.drive}
					onChange={(event) => change({ drive: event.target.checked })}
				/>
				<p className="bk-help">{NOT_COVERED}</p>
				<DestinationField value={destination} onChange={setDestination} />
				<Switch
					label="Tell me one minute before a scheduled backup"
					desc="A push message before each sign-in of a scheduled run (also before a try again), so you know the Apple request that follows is neod's. Not sent when you press Back up now."
					checked={notifyBefore}
					onChange={(event) => setNotifyBefore(event.target.checked)}
				/>
				{content.photos ? (
					<>
						<Switch
							label="Show the photos in Immich"
							desc="Immich on this host reads the archive; albums and favorites are added."
							checked={immich !== null}
							onChange={(event) =>
								setImmich(
									event.target.checked
										? { container: "", port: "2283", library: "", key: "" }
										: null,
								)
							}
						/>
						{immich ? (
							<ImmichFields
								destination={destination}
								value={immich}
								keptKey={keptKey}
								onChange={setImmich}
							/>
						) : null}
					</>
				) : null}
				{save.problem ? (
					<Banner kind="error" title={account ? "Not saved" : "Not connected"}>
						{save.problem}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** A new password for the stored Apple ID, then a test, which asks for the code if Apple wants one. */
export function PasswordDialog({
	email,
	onClose,
}: {
	email: string;
	onClose: () => void;
}) {
	const [password, setPassword] = useState("");
	const signIn = useICloudCall(async (input: string) => {
		await trpcClient.backups.icloud.setPassword.mutate({ password: input });
		await trpcClient.backups.icloud.test.mutate();
	}, "Store a new Apple ID password");
	const submit = () => signIn.mutate(password, { onSuccess: onClose });
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !signIn.isPending && onClose()}
			title="Sign in to Apple"
			subtitle={email}
			icon="key"
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={signIn.isPending}
						disabled={!password}
						onClick={submit}
					>
						Sign in
					</Button>
				</>
			}
		>
			<form
				className="stack-12"
				onSubmit={(event) => {
					event.preventDefault();
					if (password) submit();
				}}
			>
				<Field label="Apple ID password" htmlFor="ic-new-password">
					<Input
						id="ic-new-password"
						type="password"
						autoComplete="current-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
					/>
				</Field>
				{signIn.problem ? (
					<Banner kind="error" title="Sign-in did not start">
						{signIn.problem}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
