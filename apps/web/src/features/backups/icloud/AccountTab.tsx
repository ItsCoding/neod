import {
	ICLOUD_ERROR_TEXT,
	type ICloudNote,
	type ICloudProblem,
	type ICloudView,
} from "@neo/shared";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { trpcClient } from "@/lib/trpc";
import { formatBytes, formatDateTime, useZone } from "../shell/format";
import { AccountDialog, NOT_COVERED, PasswordDialog } from "./AccountDialog";
import { DriveFolderList } from "./DriveFolderList";
import { useICloud, useICloudCall } from "./queries";
import { SavedCard } from "./SavedCard";

type Account = NonNullable<ICloudView["account"]>;

/** The list of items that could not be saved, which "What was saved" points to. */
const SKIPPED_ID = "bk-icloud-skipped";

const NOTE_WORDS: Record<ICloudNote, string> = {
	no_shared_library: "Apple offered no Shared Photo Library for this account.",
	no_hidden_album: "Apple offered no Hidden album.",
	no_shared_albums: "Apple offered no shared albums.",
};

function copiedWords(account: Account): string {
	const c = account.content;
	return [
		...(c.photos ? ["Photos"] : []),
		...(c.photos && c.sharedLibrary ? ["Shared Photo Library"] : []),
		...(c.photos && c.hidden ? ["Hidden album"] : []),
		...(c.photos && c.sharedAlbums ? ["shared albums"] : []),
		...(c.photos && c.edited ? ["edited versions"] : []),
		...(c.drive
			? [
					c.driveFolders.length
						? `Drive: ${c.driveFolders.join(", ")}`
						: "all of Drive",
				]
			: []),
	].join(", ");
}

function Problem({
	title,
	problem,
}: {
	title: string;
	problem: ICloudProblem;
}) {
	return (
		<Banner kind="error" title={title}>
			{ICLOUD_ERROR_TEXT[problem.code]}
			{problem.detail ? (
				<div className="mono bk-help">{problem.detail}</div>
			) : null}
		</Banner>
	);
}

/** The paused schedule and a password that cannot be read any more, above every tab of the item. */
export function ICloudNotices() {
	const account = useICloud().data?.account;
	const [signIn, setSignIn] = useState(false);
	if (!account || (!account.signIn && account.secretsReadable)) return null;
	return (
		<>
			<Banner
				kind="error"
				title={
					account.secretsReadable
						? "Sign in needed. The schedule is paused."
						: "The stored password cannot be read"
				}
				action={
					<Button size="sm" icon="key" onClick={() => setSignIn(true)}>
						Sign in again…
					</Button>
				}
			>
				{account.signIn
					? ICLOUD_ERROR_TEXT[account.signIn.code]
					: "neod's vault key changed. Enter the password again, or disconnect."}
			</Banner>
			{signIn ? (
				<PasswordDialog
					email={account.email}
					onClose={() => setSignIn(false)}
				/>
			) : null}
		</>
	);
}

function DriveChoice({
	account,
	folders,
}: {
	account: Account;
	folders: string[];
}) {
	const stored = account.content.driveFolders;
	const [picked, setPicked] = useState<string[]>();
	const chosen = picked ?? (stored.length ? stored : folders);
	const save = useICloudCall(
		(driveFolders: string[]) =>
			trpcClient.backups.icloud.update.mutate({
				destination: account.destination,
				content: { ...account.content, driveFolders },
				immich: account.immich ? { ...account.immich, key: "" } : null,
			}),
		"Change which iCloud Drive folders are copied",
	);
	return (
		<Card
			title="Drive folders"
			subtitle="All ticked: everything, also folders you add later."
		>
			<div className="stack-12">
				<DriveFolderList
					folders={folders}
					chosen={chosen}
					onChange={setPicked}
				/>
				{save.problem ? (
					<Banner kind="error" title="Not saved">
						{save.problem}
					</Banner>
				) : null}
				<div>
					<Button
						loading={save.isPending}
						{...(chosen.length === 0
							? { disabledReason: "Pick a folder, or switch Drive off." }
							: {})}
						disabled={picked === undefined}
						onClick={() =>
							save.mutate(
								folders.every((name) => chosen.includes(name)) ? [] : chosen,
								{ onSuccess: () => setPicked(undefined) },
							)
						}
					>
						Save the Drive choice
					</Button>
				</div>
			</div>
		</Card>
	);
}

/** "What is included" of the iCloud item: the account, what the last test and the last copy said, and what is left out. */
export function AccountTab() {
	const zone = useZone();
	const go = useGo();
	const data = useICloud().data;
	const [dialog, setDialog] = useState<"change" | "password" | "disconnect">();
	const test = useICloudCall(() => trpcClient.backups.icloud.test.mutate());
	const disconnect = useICloudCall(
		() => trpcClient.backups.icloud.disconnect.mutate(),
		"Forget the Apple ID, its password and session",
	);
	const account = data?.account;
	if (!data) return <Skeleton lines={4} />;
	if (!account)
		return (
			<Banner kind="info" title="iCloud is not connected">
				{data.reason ?? "Connect it in Backups › Settings."}
			</Banner>
		);
	const { lastTest, lastRun } = account;
	const busy = data.active !== null;
	const close = () => setDialog(undefined);
	return (
		<div className="stack-16" data-testid="bk-icloud-account">
			<Card title="Apple account">
				<div className="stack-12">
					<Kv
						compact
						items={[
							{ k: "Apple ID", value: account.email },
							{
								k: "Archive",
								value: (
									<a href={`/files?path=${encodeURIComponent(account.path)}`}>
										{account.path}
									</a>
								),
							},
							{ k: "Copied", value: copiedWords(account) },
							{
								k: "Immich",
								value: account.immich ? account.immich.container : "Off",
							},
							{
								k: "Heads-up",
								value: !account.notifyBefore
									? "Off"
									: account.headsUp === "kind-off"
										? "Switched off in Backups › Settings › Notifications, so nothing is sent"
										: account.headsUp === "no-device"
											? "On, but no device gets push messages yet (Settings › Notifications)"
											: "A push message one minute before each scheduled sign-in to Apple",
							},
						]}
					/>
					{test.problem ? (
						<Banner kind="error" title="The test did not start">
							{test.problem}
						</Banner>
					) : null}
					<div className="row wrap-f g8">
						<Button
							icon="shield-check"
							loading={test.isPending}
							disabled={busy}
							onClick={() => test.mutate(undefined)}
						>
							Test connection
						</Button>
						<Button disabled={busy} onClick={() => setDialog("change")}>
							Change…
						</Button>
						<Button disabled={busy} onClick={() => setDialog("password")}>
							New password…
						</Button>
						<Button
							variant="danger"
							disabled={busy}
							onClick={() => setDialog("disconnect")}
						>
							Disconnect…
						</Button>
					</div>
				</div>
			</Card>
			<Card
				title="Last connection test"
				subtitle={lastTest ? formatDateTime(lastTest.at, zone) : undefined}
			>
				{!lastTest ? (
					<p className="bk-help">Not tested yet.</p>
				) : lastTest.error ? (
					<Problem title="The connection failed" problem={lastTest.error} />
				) : (
					<div className="stack-12">
						<Banner kind="success" title="Connection works">
							{[
								lastTest.sharedLibrary === null
									? null
									: lastTest.sharedLibrary
										? "Shared Photo Library found."
										: "No Shared Photo Library.",
								lastTest.sharedAlbums === null
									? null
									: `${lastTest.sharedAlbums} shared albums.`,
							]
								.filter(Boolean)
								.join(" ") || "Signed in."}
						</Banner>
						{lastTest.immich?.error ? (
							<Problem title="Immich" problem={lastTest.immich.error} />
						) : lastTest.immich ? (
							<p className="bk-help">Immich answers.</p>
						) : null}
					</div>
				)}
			</Card>
			{account.content.drive && lastTest?.driveFolders?.length ? (
				<DriveChoice account={account} folders={lastTest.driveFolders} />
			) : null}
			<SavedCard
				lastRun={lastRun}
				zone={zone}
				onShowSkipped={() => {
					const list = document.getElementById(SKIPPED_ID);
					list?.scrollIntoView?.({ block: "center" });
					list?.focus();
				}}
			/>
			{lastRun ? (
				<Card title="Last copy" subtitle={formatDateTime(lastRun.at, zone)}>
					<div className="stack-12">
						<Kv
							compact
							items={[
								{ k: "Checked", value: String(lastRun.checked) },
								{
									k: "Downloaded",
									value: `${lastRun.downloaded} (${formatBytes(lastRun.bytes)})`,
								},
								{
									k: "Earlier versions of changed files",
									value:
										lastRun.versionsBytes === null
											? "None"
											: formatBytes(lastRun.versionsBytes),
								},
								...(lastRun.immich?.pending
									? [
											{
												k: "Waiting for Immich",
												value: String(lastRun.immich.pending),
											},
										]
									: []),
							]}
						/>
						{lastRun.notes.map((note) => (
							<Banner key={note} kind="info" title={NOTE_WORDS[note]} />
						))}
						{lastRun.immich?.error ? (
							<Problem
								title="The photos are saved; Immich was not updated"
								problem={lastRun.immich.error}
							/>
						) : null}
						{lastRun.skippedCount ? (
							<Banner
								kind="warn"
								title={`${lastRun.skippedCount} ${lastRun.skippedCount === 1 ? "item" : "items"} could not be saved`}
							>
								<ul
									id={SKIPPED_ID}
									tabIndex={-1}
									aria-label="Items that could not be saved"
								>
									{lastRun.skipped.map((skip) => (
										<li key={skip.path}>
											<span className="mono">{skip.path}</span>:{" "}
											{ICLOUD_ERROR_TEXT[skip.reason]}
										</li>
									))}
								</ul>
								The next run tries again. The full list is in .neo/skipped.json
								of the archive.
							</Banner>
						) : null}
					</div>
				</Card>
			) : null}
			<p className="bk-help">{NOT_COVERED}</p>
			{dialog === "change" ? (
				<AccountDialog account={account} onClose={close} />
			) : null}
			{dialog === "password" ? (
				<PasswordDialog email={account.email} onClose={close} />
			) : null}
			{dialog === "disconnect" ? (
				<ConfirmDialog
					open
					danger
					onOpenChange={(open) => !open && close()}
					title="Disconnect iCloud?"
					message={`neod forgets the Apple ID, its password and session. The copied files stay in ${account.path}.`}
					confirmLabel="Disconnect"
					onConfirm={async () => {
						await disconnect.mutateAsync(undefined);
						go("/backups/settings");
					}}
				/>
			) : null}
		</div>
	);
}
