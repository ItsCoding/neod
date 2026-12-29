import {
	type ApiTokenView,
	DEFAULT_DROP_SETTINGS,
	type DropSettingsChange,
	DropSettingsInput,
	type DropSettings as DropSettingsValue,
	type TokenLifetime,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import {
	Checkbox,
	CopyField,
	Field,
	Input,
	Select,
} from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { useDataDisks } from "@/features/disk/data-disks/queries";
import { formatBytes } from "@/features/machines/format";
import { dateText, LIFETIMES } from "@/features/settings/api-tokens/labels";
import { errorText, timeAgo } from "@/features/settings/format";
import { useGatewayStatus } from "@/features/settings/network/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";
import { DropNotifyCard } from "./DropNotifyCard";
import { DropPage } from "./DropPage";
import { PublicHostname } from "./PublicHostname";
import {
	SETTINGS_KEY,
	TOKENS_KEY,
	USAGE_KEY,
	useDropSettings,
	useNasShares,
	useUploadTokens,
} from "./queries";
import { ShortcutGuide } from "./ShortcutGuide";

const GB = 1_000_000_000;

/** A disk in one of these was never a place for files. */
const HALF_MADE = new Set(["preparing", "not-finished"]);

/** The numbers of the form as text, so a half typed number is not rewritten under the cursor. */
interface FormState {
	target: "local" | "nas" | "disk";
	share: string;
	/** Its place and its own id (`diskValue`), or "": another disk at the same place is another choice. */
	disk: string;
	subdir: string;
	quotaGB: string;
	capGB: string;
	expiryDays: string;
}

const diskValue = (disk: { slot: string; diskId: string }) =>
	`${disk.slot} ${disk.diskId}`;
const storedDisk = ({ target }: Pick<DropSettingsInput, "target">) =>
	target.kind === "disk"
		? diskValue({ slot: target.disk, diskId: target.diskId })
		: null;

/** Down to a MB, the smallest limit there is. */
const round = (n: number) => String(Math.round(n * 1000) / 1000);

function formOf(settings: DropSettingsInput): FormState {
	return {
		target: settings.target.kind,
		share: settings.target.kind === "nas" ? settings.target.share : "",
		subdir: settings.target.kind === "nas" ? settings.target.subdir : "",
		disk: storedDisk(settings) ?? "",
		quotaGB: round(settings.quotaBytes / GB),
		capGB: round(settings.defaultCapBytes / GB),
		expiryDays: String(settings.defaultExpiryDays),
	};
}

/** The settings the form says, checked with the server's own schema; `errors` are plain sentences by field. */
export function parseForm(form: FormState): {
	value?: DropSettingsInput;
	errors: Partial<Record<keyof FormState, string>>;
} {
	const errors: Partial<Record<keyof FormState, string>> = {};
	const quota = Number(form.quotaGB);
	const cap = Number(form.capGB);
	const days = Number(form.expiryDays);
	if (!Number.isFinite(quota) || form.quotaGB.trim() === "" || quota < 1)
		errors.quotaGB = "The quota is at least 1 GB.";
	if (!Number.isFinite(cap) || form.capGB.trim() === "" || cap < 0.001)
		errors.capGB = "The limit is at least 1 MB.";
	if (!Number.isInteger(days) || days < 1 || days > 30)
		errors.expiryDays = "Use a whole number of days from 1 to 30.";
	if (form.target === "nas" && form.share === "")
		errors.share = "Choose a share.";
	if (form.target === "disk" && form.disk === "")
		errors.disk = "Choose a disk.";
	if (
		form.target === "nas" &&
		(form.subdir.startsWith("/") ||
			form.subdir.split("/").includes("..") ||
			form.subdir.includes("\\"))
	)
		errors.subdir = "Use a folder below the share, such as drop/files.";
	if (Object.keys(errors).length > 0) return { errors };
	const [disk, diskId] = form.disk.split(" ");
	const parsed = DropSettingsInput.safeParse({
		target:
			form.target === "nas"
				? { kind: "nas", share: form.share, subdir: form.subdir.trim() }
				: form.target === "disk"
					? { kind: "disk", disk, diskId }
					: { kind: "local" },
		quotaBytes: Math.round(quota * GB),
		defaultCapBytes: Math.round(cap * GB),
		defaultExpiryDays: days,
	});
	if (!parsed.success) {
		return { errors: { subdir: "These values are not accepted." } };
	}
	return { value: parsed.data, errors };
}

/** The two cards that share one stored row: each has its own fields and its own Save. */
type Part = "defaults" | "storage";

const TARGET = ["target", "share", "subdir", "disk"] as const;
const FIELDS = {
	defaults: ["capGB", "expiryDays"],
	storage: [...TARGET, "quotaGB"],
} as const satisfies Record<Part, readonly (keyof FormState)[]>;

/**
 * What saving one card sends: the fields that say something else than what is stored, and no other. The form shows rounded
 * numbers, and its copy of a field nobody touched may be older than the stored one: neither is to be written back.
 */
function changeOf(part: Part, form: FormState, settings: DropSettingsValue) {
	const stored = formOf(settings);
	const numbers: readonly string[] = ["quotaGB", "capGB", "expiryDays"];
	const touched = (key: keyof FormState) =>
		numbers.includes(key) && form[key].trim() !== ""
			? Number(form[key]) !== Number(stored[key])
			: form[key] !== stored[key];
	const typed: FormState = formOf(DEFAULT_DROP_SETTINGS);
	const own = FIELDS[part].filter(touched);
	const moved = part === "storage" && TARGET.some(touched);
	for (const key of moved ? [...own, ...TARGET] : own)
		Object.assign(typed, { [key]: form[key] });
	const { value, errors } = parseForm(typed);
	const has = (key: keyof FormState) =>
		(own as readonly (keyof FormState)[]).includes(key);
	const change: DropSettingsChange | undefined = value && {
		...(moved ? { target: value.target } : {}),
		...(has("quotaGB") ? { quotaBytes: value.quotaBytes } : {}),
		...(has("capGB") ? { defaultCapBytes: value.defaultCapBytes } : {}),
		...(has("expiryDays")
			? { defaultExpiryDays: value.defaultExpiryDays }
			: {}),
	};
	return { errors, change };
}

export function SettingsForm({
	part,
	settings,
}: {
	part: Part;
	settings: DropSettingsValue;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const features = useFeatures();
	// A change made elsewhere (another device) shows in every field that was not typed in.
	const followed = useFollowing(formOf(settings));
	const form = followed.value;
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	useKeepMounted(JSON.stringify(form) !== JSON.stringify(formOf(settings)));
	const shares = useNasShares(
		form.target === "nas" && (features?.includes("settings.storage") ?? true),
	);

	const disks = useDataDisks(part === "storage").data?.disks ?? [];
	const stored = storedDisk(settings);
	const usable = disks.filter(
		(d) => diskValue(d) === stored || !HALF_MADE.has(d.state),
	);
	const chosen =
		form.target === "disk"
			? disks.find((d) => diskValue(d) === form.disk)
			: undefined;
	const [plainOk, setPlainOk] = useState("");

	const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
		followed.set((f) => ({ ...f, [key]: value }));
	const { change, errors } = changeOf(part, form, settings);
	/** The chosen disk is not the stored one and is not encrypted: the owner says that this is all right first. */
	const asksPlain =
		chosen !== undefined && !chosen.encrypted && diskValue(chosen) !== stored;
	const missing =
		asksPlain && plainOk !== diskValue(chosen)
			? "Tick the box first: this disk is not encrypted."
			: undefined;
	const shown = attempted ? errors : {};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setAttempted(true);
		if (!change || missing) return;
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.drop.settings.set.mutate({
					...change,
					...(asksPlain ? { acceptPlain: true as const } : {}),
				}),
			);
			// as neod keeps it: a number or a folder written another way is not an unsaved change
			followed.saved(form, formOf({ ...settings, ...change }));
			await queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
			await queryClient.invalidateQueries({ queryKey: USAGE_KEY });
			toast("Drop settings saved", { kind: "success" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<form className="drp-form" onSubmit={(event) => void submit(event)}>
			{part === "storage" ? (
				<>
					<Field
						label="Where Drop keeps its files"
						htmlFor="drop-target"
						help={
							form.target === "local"
								? "A folder on the host, inside neod's own state."
								: form.target === "disk"
									? "Drop keeps its files in its own folder on the disk."
									: "A NAS share is not encrypted by neod."
						}
					>
						<Select
							id="drop-target"
							value={form.target}
							onChange={(event) =>
								set("target", event.target.value as FormState["target"])
							}
							options={[
								{ value: "local", label: "Local folder on the host" },
								{ value: "nas", label: "A NAS share" },
								...(usable.length > 0 || form.target === "disk"
									? [{ value: "disk", label: "A data disk" }]
									: []),
							]}
						/>
					</Field>
					{form.target === "disk" ? (
						<>
							<Field
								label="Disk"
								htmlFor="drop-disk"
								error={shown.disk}
								help="You can change this only while Drop is empty."
							>
								<Select
									id="drop-disk"
									value={form.disk}
									onChange={(event) => set("disk", event.target.value)}
									options={[
										...(chosen ? [] : [{ value: form.disk, label: "Choose…" }]),
										...usable.map((d) => ({
											value: diskValue(d),
											label: `${d.name} (${
												d.state !== "ready"
													? "not connected"
													: d.freeBytes === null
														? "connected"
														: `${formatBytes(d.freeBytes)} free`
											})`,
											disabled: d.state !== "ready" && diskValue(d) !== stored,
										})),
									]}
								/>
							</Field>
							{chosen && !chosen.encrypted ? (
								<Banner kind="warn" title="This disk is not encrypted">
									{`Files that people send you are stored on ${chosen.name} without encryption.`}
								</Banner>
							) : null}
							{asksPlain ? (
								<Checkbox
									label="I understand that Drop's files are not encrypted there"
									checked={plainOk === diskValue(chosen)}
									onChange={(event) =>
										setPlainOk(event.target.checked ? diskValue(chosen) : "")
									}
								/>
							) : null}
						</>
					) : null}
					{form.target === "nas" ? (
						<>
							<Field label="Share" htmlFor="drop-share" error={shown.share}>
								<Select
									id="drop-share"
									value={form.share}
									onChange={(event) => set("share", event.target.value)}
									options={[
										{
											value: "",
											label: shares.isPending ? "Loading…" : "Choose…",
										},
										...(shares.data ?? []).map((m) => ({
											value: m.spec.name,
											label: m.spec.name,
										})),
									]}
								/>
							</Field>
							<Field
								label="Folder on the share"
								htmlFor="drop-subdir"
								optional
								error={shown.subdir}
							>
								<Input
									id="drop-subdir"
									value={form.subdir}
									placeholder="drop"
									onChange={(event) => set("subdir", event.target.value)}
								/>
							</Field>
						</>
					) : null}
					<Field
						label="Quota (GB)"
						htmlFor="drop-quota"
						help="Everything in Drop counts, uploads in progress too."
						error={shown.quotaGB}
					>
						<Input
							id="drop-quota"
							inputMode="decimal"
							value={form.quotaGB}
							onChange={(event) => set("quotaGB", event.target.value)}
						/>
					</Field>
				</>
			) : (
				<>
					<Field
						label="Default size limit (GB)"
						htmlFor="drop-cap"
						help="For one room or one upload-only link."
						error={shown.capGB}
					>
						<Input
							id="drop-cap"
							inputMode="decimal"
							value={form.capGB}
							onChange={(event) => set("capGB", event.target.value)}
						/>
					</Field>
					<Field
						label="Default expiry (days)"
						htmlFor="drop-expiry"
						help="For links and rooms, 1 to 30 days."
						error={shown.expiryDays}
					>
						<Input
							id="drop-expiry"
							inputMode="numeric"
							value={form.expiryDays}
							onChange={(event) => set("expiryDays", event.target.value)}
						/>
					</Field>
				</>
			)}
			{error ? (
				<Banner kind="error" title="Not saved">
					{error}
				</Banner>
			) : null}
			<ChangedMeanwhile show={followed.meanwhile} onLoad={followed.load} />
			<div>
				<Button
					type="submit"
					variant="primary"
					loading={busy}
					disabled={busy}
					disabledReason={missing}
				>
					Save
				</Button>
			</div>
		</form>
	);
}

/** Drop's files are on a data disk that is away: Drop is off, for the owner's devices and for everybody with a link. */
function DiskAway({ settings }: { settings: DropSettingsValue }) {
	const { target } = settings;
	const disks = useDataDisks(target.kind === "disk").data?.disks;
	if (target.kind !== "disk" || !disks) return null;
	// another disk that got its place is not Drop's
	const disk = disks.find((d) => diskValue(d) === storedDisk(settings));
	if (disk?.state === "ready") return null;
	return (
		<Banner
			kind="error"
			title={
				!disk
					? "Drop is off: neod does not know its disk any more"
					: disk.state === "read-only"
						? `Drop is off: ${disk.name} can only be read now`
						: disk.state === "errors"
							? `Drop is off: ${disk.name} had errors`
							: `Drop is off: ${disk.name} is not connected`
			}
			action={
				<NavLink className="btn btn-secondary btn-sm" href="/disk/drives">
					Open Drives
				</NavLink>
			}
		>
			{disk
				? "People with your links see that they are not available. It works again when the disk is back."
				: "Choose another place for the files below. What was in Drop is still on the disk."}
		</Banner>
	);
}

/** Makes an upload-only token. The token is shown once, in this dialog's state only (never in the query cache). */
function CreateTokenDialog({
	host,
	onClose,
}: {
	host: string | undefined;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [name, setName] = useState("");
	// A token on a lost phone must not work for ever: a year unless the owner chooses otherwise.
	const [lifetime, setLifetime] = useState<TokenLifetime>("1y");
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [created, setCreated] = useState<string>();
	const nameError =
		name.trim().length === 0
			? "Give the token a name."
			: name.trim().length > 60
				? "A name is at most 60 characters."
				: undefined;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setAttempted(true);
		if (nameError) return;
		setBusy(true);
		setError(undefined);
		try {
			const made = await retryAfterConfirm(() =>
				trpcClient.apiTokens.create.mutate({
					name: name.trim(),
					kind: "drop-upload",
					ceiling: "read",
					allowShell: false,
					lifetime,
				}),
			);
			setCreated(made.token);
			await queryClient.invalidateQueries({ queryKey: TOKENS_KEY });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	if (created !== undefined) {
		return (
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title="Token created"
				subtitle={name.trim()}
				icon="check-circle"
				size="lg"
				phone="full"
				footer={
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				}
			>
				<Banner kind="warn" title="This token is shown only once.">
					Copy it now. neod keeps only a fingerprint of it; if it is lost,
					revoke it and make a new one.
				</Banner>
				<Field label="Token" className="mt16">
					<CopyField value={created} label="Token" />
				</Field>
				<ShortcutGuide host={host} token={created} />
			</Dialog>
		);
	}
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="New upload-only token"
			subtitle="For the iPhone Shortcut. It can only add things to Drop."
			icon="key"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form="drop-token-form"
						variant="primary"
						loading={busy}
						disabled={busy}
					>
						Create token
					</Button>
				</>
			}
		>
			<form
				id="drop-token-form"
				className="drp-form"
				onSubmit={(event) => void submit(event)}
			>
				<Field
					label="Name"
					htmlFor="drop-token-name"
					help="Where it is used, for example your iPhone."
					error={attempted ? nameError : undefined}
				>
					<Input
						id="drop-token-name"
						maxLength={60}
						value={name}
						invalid={attempted && Boolean(nameError)}
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				<Field
					label="Lifetime"
					htmlFor="drop-token-lifetime"
					help="After this the token stops working and you make a new one. Choose No expiry only if you accept that a lost phone keeps working until you revoke the token."
				>
					<Select
						id="drop-token-lifetime"
						value={lifetime}
						onChange={(event) =>
							setLifetime(event.target.value as TokenLifetime)
						}
						options={[...LIFETIMES]}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="Not created">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}

function TokenRow({
	token,
	onRevoke,
}: {
	token: ApiTokenView;
	onRevoke: () => void;
}) {
	return (
		<li className="drp-token">
			<div className="drp-token-main">
				<b>{token.name}</b>
				<span className="mono muted">neo_{token.prefix}…</span>
			</div>
			<span className="muted">
				{token.lastUsedAt === null
					? "Never used"
					: `Used ${timeAgo(token.lastUsedAt)}`}
			</span>
			<span className="muted">
				{token.expiresAt === null
					? "No expiry"
					: `Expires ${dateText(token.expiresAt)}`}
			</span>
			{token.state === "revoked" ? (
				<Badge kind="neutral" sq>
					Revoked
				</Badge>
			) : token.state === "expired" ? (
				<Badge kind="warn" sq>
					Expired
				</Badge>
			) : (
				<Button size="sm" variant="danger" onClick={onRevoke}>
					Revoke…
				</Button>
			)}
		</li>
	);
}

function Tokens({ host }: { host: string | undefined }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const tokens = useUploadTokens();
	const [creating, setCreating] = useState(false);
	const [revoking, setRevoking] = useState<ApiTokenView>();
	return (
		<>
			<SectionHead
				title="Upload-only tokens"
				desc="A token for the iPhone Shortcut. It can send files, text and links to Drop and nothing else: not read the history, not use MCP."
				actions={
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setCreating(true)}
					>
						New token
					</Button>
				}
			/>
			{tokens.isPending ? (
				<Skeleton kind="rows" lines={1} />
			) : tokens.isError ? (
				<Banner
					kind="error"
					title="Could not load the tokens"
					action={
						<RetryButton
							loading={tokens.isFetching}
							onClick={() => void tokens.refetch()}
						/>
					}
				>
					{errorText(tokens.error)}
				</Banner>
			) : tokens.data.length === 0 ? (
				<p className="muted">No upload-only token yet.</p>
			) : (
				<ul className="drp-tokens">
					{tokens.data.map((token) => (
						<TokenRow
							key={token.id}
							token={token}
							onRevoke={() => setRevoking(token)}
						/>
					))}
				</ul>
			)}
			{creating ? (
				<CreateTokenDialog host={host} onClose={() => setCreating(false)} />
			) : null}
			{revoking ? (
				<ConfirmDialog
					open
					danger
					title={`Revoke ${revoking.name}?`}
					message="The Shortcut that uses this token stops working. This cannot be undone; make a new token to give access again."
					confirmLabel="Revoke token"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.apiTokens.revoke.mutate({ id: revoking.id }),
						);
						await queryClient.invalidateQueries({ queryKey: TOKENS_KEY });
						toast(`Token ${revoking.name} revoked`, { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setRevoking(undefined);
					}}
				/>
			) : null}
		</>
	);
}

function hostOf(url: string | null | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).host;
	} catch {
		return undefined;
	}
}

function Settings() {
	const settings = useDropSettings();
	const features = useFeatures();
	const gateway = useGatewayStatus(features?.includes("gateway") ?? false);
	const host = hostOf(gateway.data?.panelUrl);
	const form = (part: Part) =>
		settings.isPending ? (
			<Skeleton kind="rows" lines={2} />
		) : settings.isError && !settings.data ? (
			<Banner
				kind="error"
				title="Could not load the settings"
				action={
					<RetryButton
						loading={settings.isFetching}
						onClick={() => void settings.refetch()}
					/>
				}
			>
				{errorText(settings.error)}
			</Banner>
		) : (
			<SettingsForm part={part} settings={settings.data} />
		);
	return (
		<div className="drp-sections">
			{settings.data ? <DiskAway settings={settings.data} /> : null}
			<section aria-label="Public address">
				<Card
					title="Public address"
					subtitle="The address of the links you share with people outside your network."
				>
					<PublicHostname />
				</Card>
			</section>
			<section aria-label="New links and rooms">
				<Card
					title="New links and rooms"
					subtitle="What a new one starts with. You can change each one when you make it."
				>
					{form("defaults")}
				</Card>
			</section>
			<DropNotifyCard />
			<section aria-label="Storage">
				<Card
					title="Storage"
					subtitle="Where the files are kept and how much room Drop may use."
				>
					{form("storage")}
				</Card>
			</section>
			<section aria-label="iPhone Shortcut">
				<Card
					title="iPhone Shortcut"
					subtitle="Share a photo, a file or a link from any app straight into Drop."
				>
					<div className="stack-16">
						<Tokens host={host} />
						<ShortcutGuide host={host} />
					</div>
				</Card>
			</section>
		</div>
	);
}

export function DropSettingsPage() {
	return (
		<DropPage current="settings">
			<Settings />
		</DropPage>
	);
}

export { SETTINGS_KEY };
