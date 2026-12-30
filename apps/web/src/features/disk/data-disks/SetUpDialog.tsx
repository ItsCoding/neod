import {
	DATA_DISK_NAME_MAX,
	DATA_SLOTS,
	DataDiskName,
	type DataDiskPeekResult,
	type DataDiskThing,
	type DataDiskView,
	type DataSlot,
	type Drive,
	diskAgainCommand,
	driveLayoutDigest,
	type JobView,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import {
	Checkbox,
	Field,
	Input,
	RadioCards,
	Select,
} from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { filesHref } from "@/features/files/href";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal, useWatchJob } from "@/lib/use-watch-job";
import { useDriveBlocked } from "../drives/actions";
import { confirmPhrase, deviceName, driveTitle } from "../drives/format";
import { DRIVES_KEY } from "../drives/queries";
import { formatSize } from "../format";
import { Command } from "./Command";
import { RecoveryKey } from "./Encryption";
import { AFTER_DISK_WORK, useDataDisks, useRefreshDataDisks } from "./queries";
import { placeFor } from "./words";

type Mode = "keep" | "erase";
type Step = "look" | "name" | "confirm";

const ENCRYPTED_FS = "crypto_LUKS";
const isEncrypted = (look: DataDiskPeekResult) => look.fsType === ENCRYPTED_FS;

const THINGS: Record<DataDiskThing, string> = {
	apps: "the data of apps",
	machines: "disks of machines",
	docker: "Docker's images",
	drop: "files of Drop",
	other: "other things of neod",
};
/** What neod kept on the disk, in words; null when it found nothing of its own there. */
function thingsOn(look: DataDiskPeekResult): string | null {
	const words = (look.neod ?? []).map((kind) => THINGS[kind]);
	if (words.length < 2) return words[0] ?? null;
	return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
/** It came with files that were copied from a data disk: the marker is of another file system. */
const isCopy = (look: DataDiskPeekResult) =>
	look.marker !== null && look.marker.fsUuid !== look.uuid;

/** The heading for a disk that can be kept. Files of the owner's own are counted in `empty`, what neod kept there is not. */
function foundTitle(look: DataDiskPeekResult): string {
	if (thingsOn(look))
		return isCopy(look)
			? "This disk holds a copy of neod's things"
			: "This was a data disk of neod, and its things are still on it";
	if (isCopy(look))
		return look.empty
			? "This disk has the mark of another data disk"
			: "This disk holds files";
	if (look.marker || look.neod)
		return `This was a data disk of neod${look.empty ? "" : ", and there are files on it"}`;
	return look.empty
		? "There are no files on this disk"
		: "This disk holds files";
}

/** What a look found, as a heading and lines; `keep`: why the files cannot be kept, when they cannot. */
function foundWords(look: DataDiskPeekResult): {
	title: string;
	lines: string[];
	keep: string | null;
} {
	const label = look.label ? `, named ${look.label}` : "";
	const size =
		look.usedBytes !== null && look.sizeBytes !== null
			? `${formatSize(look.usedBytes)} used of ${formatSize(look.sizeBytes)}.`
			: look.sizeBytes !== null
				? `${formatSize(look.sizeBytes)}.`
				: "";
	const line = look.fsType ? [`${look.fsType}${label}. ${size}`.trim()] : [];
	if (look.blank)
		return {
			title: "Nothing is on this disk",
			lines: ["No files and no partitions."],
			keep: null,
		};
	if (look.partition === null && look.partitions.length > 1)
		return {
			title: `This disk has ${look.partitions.length} parts with files`,
			lines: [
				"neod can keep the files of one of them. Choose it to see what is on it.",
			],
			keep: "Choose a part first.",
		};
	switch (look.cannotKeep) {
		case "key-here":
			return {
				title: "This server has a key for this disk",
				lines: [
					"The disk is encrypted, and it was a data disk of this server before. neod can use it again with everything on it.",
				],
				keep: "Use it again with the command above. That keeps the files.",
			};
		case "errors":
			return {
				title: "This disk has errors",
				lines: [
					...line,
					"neod does not repair disks. Your files are still there and nothing was changed. Repair the disk on a computer first, or copy your files off it.",
				],
				keep: "Not possible while the disk has errors.",
			};
		case "unchecked":
			return {
				title: "neod could not look at this disk",
				lines: [
					...line,
					"So nothing is known about the files on it. Nothing was changed. Close this and try again.",
				],
				keep: "Not possible while neod cannot look at the files.",
			};
		case "folder":
			return {
				title: "There is a folder named neod on this disk",
				lines: [
					...line,
					"It is not one of neod's own, and neod needs that name. Rename the folder on a computer, then try again.",
				],
				keep: "Not possible while that folder is there.",
			};
		case "no-id":
			return {
				title: "neod cannot tell this disk from others",
				lines: [
					...line,
					"Its files have no id that neod could find them by after a restart.",
				],
				keep: "Not possible for this disk.",
			};
		case "type":
			return isEncrypted(look)
				? {
						title: "This disk is encrypted, and this server has no key for it",
						lines: [
							"When it was a data disk of neod on another system, or on this server before it was installed again, its recovery key opens it.",
						],
						keep: "Use it again with the command above. That keeps the files.",
					}
				: {
						title: look.fsType
							? "neod cannot keep these files"
							: "neod finds no files it knows",
						lines: [
							...line,
							look.fsType
								? "neod can keep disks that were made for Linux (ext4 or xfs). Copy the files off this one first if you need them."
								: "The disk is divided, but there is nothing on it that neod can read. That does not mean it is empty.",
						],
						keep: "Not possible for this disk.",
					};
	}
	const more = look.more > 0 ? ` and ${look.more} more` : "";
	const things = thingsOn(look);
	return {
		title: foundTitle(look),
		lines: [
			...line,
			...(look.entries.length > 0
				? [`On it: ${look.entries.join(", ")}${more}.`]
				: []),
			...(things
				? [`neod kept on it: ${things}.`]
				: look.empty && (look.marker || look.neod)
					? ["neod found nothing it kept there."]
					: []),
			...(look.marker || look.neod
				? [
						!isCopy(look)
							? "It was a data disk of neod before, of this system or of another one. What neod kept on it stays there when you keep the files."
							: "The files on it were copied from a data disk of neod. It becomes a disk of its own: what waits for that other disk goes on waiting for it.",
					]
				: []),
		],
		keep: null,
	};
}

/** Every partition of the drive, also one that neod cannot read: an erase takes them all. */
const partsOf = (drive: Drive, look: DataDiskPeekResult) => [
	...drive.partitions,
	...look.partitions
		.filter((path) => !drive.partitions.some((p) => p.path === path))
		.map((path) => ({ path, label: null, fsType: null, sizeBytes: null })),
];
const partName = (part: { path: string; label: string | null }) =>
	`${deviceName(part.path)}${part.label ? ` (${part.label})` : ""}`;

/** What the choice to erase takes: the whole drive, with every part by its name. */
function eraseText(drive: Drive, look: DataDiskPeekResult): string {
	const parts = partsOf(drive, look);
	const names = parts.map(partName);
	const on =
		parts.length > 1
			? `, with all ${parts.length} parts: ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
			: look.usedBytes
				? `, with ${formatSize(look.usedBytes)} of files`
				: "";
	const things = thingsOn(look);
	return `The whole disk is erased, for good: ${formatSize(drive.sizeBytes)}${on}.${things ? ` That takes ${things} too.` : ""}`;
}

/**
 * What an erase takes: the size of the whole drive, and every partition with what is known of it. Only the one that was looked at
 * has its used room and its folders; one that cannot be read is named as well.
 */
function lossText(drive: Drive, look: DataDiskPeekResult): string[] {
	const parts = partsOf(drive, look);
	const line = (part: (typeof parts)[number]): string => {
		const name = partName(part);
		const size =
			part.sizeBytes === null ? "" : `, ${formatSize(part.sizeBytes)}`;
		const looked = part.path === look.partition;
		const fsType = part.fsType ?? (looked ? look.fsType : null);
		if (fsType === null)
			return `${name}${size}: cannot be read; it is erased too`;
		if (fsType === ENCRYPTED_FS)
			return `${name}${size}: encrypted, so neod cannot see what is in it; it is erased too`;
		const known = `${name}${size}: ${fsType}`;
		if (!looked)
			return parts.length > 1
				? `${known}, not looked into; it is erased too`
				: known;
		if (look.usedBytes === null)
			return `${known}, and neod could not see what is in it`;
		const names = look.entries.slice(0, 5).join(", ");
		const more = Math.max(0, look.entries.length - 5) + look.more;
		return `${known}, ${formatSize(look.usedBytes)} used${
			names ? ` in ${names}${more > 0 ? ` and ${more} more` : ""}` : ""
		}`;
	};
	const things = thingsOn(look);
	return [
		`The whole disk: ${formatSize(drive.sizeBytes)}${
			parts.length > 1 ? `, all ${parts.length} parts` : ""
		}`,
		...parts.map(line),
		...(things ? [`What neod kept on it: ${things}`] : []),
	];
}

const STEP_ICON: Record<JobView["steps"][number]["state"], IconName> = {
	pending: "minus",
	running: "loader",
	done: "check",
	failed: "x",
};
const STEP_WORD: Record<JobView["steps"][number]["state"], string> = {
	pending: "waiting",
	running: "running",
	done: "done",
	failed: "failed",
};

function Steps({ job }: { job: JobView | null }) {
	if (!job) return <Skeleton kind="rows" lines={4} />;
	return (
		<ol className="ddk-steps" aria-label="Steps">
			{job.steps.map((step) => (
				<li key={step.label} className={`is-${step.state}`}>
					<Icon
						name={STEP_ICON[step.state]}
						size="sm"
						spin={step.state === "running"}
					/>
					<span>
						{step.label}
						<span className="sr-only">, {STEP_WORD[step.state]}</span>
					</span>
				</li>
			))}
		</ol>
	);
}

/** Whether the job had begun to erase: from then on the disk is not what it was. */
const hadErased = (job: JobView) =>
	job.steps.some(
		(s) => s.label === "Erasing the disk" && s.state !== "pending",
	);

const Points = ({ children }: { children: ReactNode }) => (
	<ul className="dsk-points">{children}</ul>
);

/**
 * "Set up as data disk": looks at the drive, lets the owner keep what is on it or erase it, asks for a name, says what will
 * happen or be lost, and shows the work and its result. An encrypted disk ends with its recovery key, which only the terminal of
 * the server shows.
 */
export function SetUpDialog({
	drive: opened,
	unfinished,
	onClose,
}: {
	drive: Drive;
	/** The disk of an earlier set up of this drive that was cut off. */
	unfinished?: DataDiskView;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const refresh = useRefreshDataDisks();
	const retryAfterConfirm = useRetryAfterConfirm();
	const blocked = useDriveBlocked();
	const list = useDataDisks().data;
	const place = list ? placeFor(list) : null;
	const [drive, setDrive] = useState(opened);
	const [look, setLook] = useState<DataDiskPeekResult | null>(null);
	const [lookError, setLookError] = useState<string>();
	const [step, setStep] = useState<Step>("look");
	const [mode, setMode] = useState<Mode | null>("keep");
	const [name, setName] = useState(unfinished?.name ?? "");
	const [plainOk, setPlainOk] = useState(false);
	const [sure, setSure] = useState(false);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [work, setWork] = useState<{ jobId: string; slot: DataSlot } | null>(
		null,
	);
	const { job, linkError } = useWatchJob(work?.jobId, {
		invalidate: AFTER_DISK_WORK,
	});
	const asked = useRef(false);

	const lookAt = useCallback(
		async (partition: string | null, fresh: boolean) => {
			setLook(null);
			setLookError(undefined);
			try {
				// the unit an earlier try left holds the drive: it goes before the look, and nothing on the drive changes by that
				if (unfinished && !fresh && !opened.changeable)
					await trpcClient.disk.data.clear.mutate({ slot: unfinished.slot });
				const now = (
					await queryClient.fetchQuery({
						queryKey: DRIVES_KEY,
						queryFn: () => trpcClient.disk.drives.query(),
						staleTime: 0,
					})
				).drives.find((d) => d.id === opened.id);
				if (!now) throw new Error("That drive is not there any more.");
				setDrive(now);
				const found = await trpcClient.disk.data.peek.mutate({
					driveId: now.id,
					expect: driveLayoutDigest(now),
					partition,
				});
				setLook(found);
				const { keep } = foundWords(found);
				// files that cannot be kept: the owner chooses to erase them, neod does not choose it for them
				setMode(found.blank ? "erase" : keep !== null ? null : "keep");
				setName((before) => {
					if (before !== "") return before;
					const label = DataDiskName.safeParse(found.label ?? "");
					return label.success && !isEncrypted(found)
						? label.data
						: "Data disk";
				});
			} catch (cause) {
				setLookError(errorText(cause));
			}
		},
		[opened, queryClient, unfinished],
	);
	useEffect(() => {
		// once, also when React runs the effect twice: every look is on record
		if (asked.current) return;
		asked.current = true;
		void lookAt(null, false);
	}, [lookAt]);

	const found = look ? foundWords(look) : null;
	const { phrase, help } = confirmPhrase(drive);
	const erases = mode === "erase";
	const encrypts = look?.encrypts ?? null;
	const nameOk = DataDiskName.safeParse(name).success;
	const again = look !== null && isEncrypted(look) && look.partition !== null;
	// a server that encrypts its own disk: files that stay as they are would be the only thing of it anybody can read
	const askPlain = !erases && encrypts === true;
	const ready =
		look !== null &&
		mode !== null &&
		(!erases || ((look.blank || sure) && typed.trim() === phrase));

	const start = async () => {
		if (!look || !ready || busy) return;
		setBusy(true);
		setError(undefined);
		const base = {
			driveId: drive.id,
			expect: driveLayoutDigest(drive),
			name: name.trim(),
		};
		try {
			const started = erases
				? await retryAfterConfirm(
						() =>
							trpcClient.disk.data.attach.mutate({
								...base,
								mode: "erase",
								confirm: typed.trim(),
							}),
						{
							summary: [
								`Erase ${deviceName(drive.path)} (${driveTitle(drive)}) and set it up as the data disk ${base.name}`,
							],
						},
					)
				: await trpcClient.disk.data.attach.mutate({
						...base,
						mode: "keep",
						partition: look.partition ?? "",
						takeOver: look.marker !== null,
					});
			setWork(started);
			await refresh();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const restart = () => {
		setWork(null);
		setError(undefined);
		setStep("look");
		setTyped("");
		setSure(false);
		void lookAt(null, true);
	};

	const subtitle = `${driveTitle(drive)} · ${deviceName(drive.path)} · ${formatSize(drive.sizeBytes)}`;
	const shell = (
		title: string,
		footer: ReactNode,
		children: ReactNode,
		icon: IconName = "hard-drive",
		bad = false,
	) => (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			subtitle={subtitle}
			icon={icon}
			{...(bad ? { tone: "bad" as const } : {})}
			closeDisabled={busy}
			footer={footer}
		>
			<div className="stack-16 ddk-flow">{children}</div>
		</Dialog>
	);

	// ---- the work and its result ----

	if (work) {
		const made = list?.disks.find((d) => d.slot === work.slot);
		if (!isJobFinal(job))
			return shell(
				"Setting up the disk",
				<Button onClick={onClose}>Close</Button>,
				<>
					<Steps job={job} />
					<p className="dim">
						Do not unplug the disk. You can close this window: the work goes on,
						and the card of the disk shows how far it is.
					</p>
					{linkError ? <Banner kind="warn">{linkError}</Banner> : null}
				</>,
			);
		if (job?.state !== "succeeded") {
			const half = job !== null && hadErased(job);
			return shell(
				"The disk is not set up",
				<>
					<Button onClick={onClose}>Close</Button>
					<Button variant="primary" onClick={restart}>
						Try again
					</Button>
				</>,
				<>
					{half ? (
						<Banner kind="error" title="This disk is half made">
							The old files are gone, and the disk cannot be used yet. Try
							again: it starts over and nothing more is lost.
						</Banner>
					) : (
						<Banner kind="info" title="Your files are unchanged">
							Nothing on the disk was erased.
						</Banner>
					)}
					<Steps job={job} />
					<p>{job?.message || "The work did not finish."}</p>
					<p className="dim">
						Check the disk's cable and power. If it fails again, look at the
						Health details of the drive: it may be broken.
					</p>
				</>,
				"alert-triangle",
				true,
			);
		}
		return shell(
			`${made?.name ?? name.trim()} is ready`,
			<Button variant="primary" onClick={onClose}>
				Done
			</Button>,
			<>
				<p>
					{made?.freeBytes != null
						? `${formatSize(made.freeBytes)} are free. `
						: ""}
					{made?.removable
						? "The disk connects by itself when you plug it in."
						: "The disk connects by itself after every restart."}
					{made?.encrypted ? " It is encrypted." : ""}
				</p>
				{made ? <RecoveryKey disk={made} blocked={blocked} /> : null}
				<div className="ddk-block">
					<h3>What now</h3>
					<ul className="ddk-rows">
						{made ? (
							<li>
								<Icon name="folder" />
								<span>
									<NavLink
										className="btn-link"
										href={filesHref(made.path, undefined)}
										onClick={onClose}
									>
										Open it in Files
									</NavLink>{" "}
									for your own files
								</span>
							</li>
						) : null}
						<li>
							<Icon name="package" />
							<span>
								<NavLink className="btn-link" href="/store" onClick={onClose}>
									Install an app
								</NavLink>{" "}
								and choose this disk for its data
							</span>
						</li>
						<li>
							<Icon name="inbox" />
							<span>
								<NavLink
									className="btn-link"
									href="/drop/settings"
									onClick={onClose}
								>
									Use it for Drop
								</NavLink>{" "}
								in Drop's settings
							</span>
						</li>
					</ul>
				</div>
			</>,
			"check-circle",
		);
	}

	const failed = error ? (
		<Banner
			kind="error"
			title="Not started"
			action={
				// the drive may be another one than the one that was looked at, or hold something else by now
				<Button size="sm" disabled={busy} onClick={restart}>
					Look again
				</Button>
			}
		>
			{error}
		</Banner>
	) : null;

	// ---- 1: what is on it ----

	if (step === "look")
		return shell(
			"Set up as data disk",
			<>
				<Button onClick={onClose}>Cancel</Button>
				<Button
					variant="primary"
					disabled={look === null}
					disabledReason={
						look !== null && mode === null
							? "Choose what to do with the files first."
							: undefined
					}
					onClick={() => setStep("name")}
				>
					Next
				</Button>
			</>,
			lookError ? (
				<Banner
					kind="error"
					title="neod could not look at this disk"
					action={
						<Button size="sm" onClick={() => void lookAt(null, true)}>
							Try again
						</Button>
					}
				>
					{lookError}
				</Banner>
			) : !look || !found ? (
				<div aria-live="polite">
					<p className="dim">
						neod looks at what is on the disk. Nothing is changed.
					</p>
					<Skeleton kind="rows" lines={2} />
				</div>
			) : (
				<>
					<div className="ddk-found" aria-live="polite">
						<b>{found.title}</b>
						{found.lines.map((line) => (
							<p key={line}>{line}</p>
						))}
						{again && look.partition ? (
							place ? (
								<>
									<p>
										In the terminal of the server, run this. It asks for what it
										needs:
									</p>
									<Command
										line={diskAgainCommand(place, look.partition)}
										label="the command to use it again"
									/>
								</>
							) : list ? (
								<p>
									All {DATA_SLOTS.length} places for data disks are taken. Take
									a disk you do not use any more off the list first, then neod
									shows the command to use this one again.
								</p>
							) : null
						) : null}
					</div>
					{look.partitions.length > 1 ? (
						<Field label="Part of the disk" htmlFor="set-up-part">
							<Select
								id="set-up-part"
								value={look.partition ?? ""}
								onChange={(event) =>
									void lookAt(event.target.value || null, true)
								}
								options={[
									{ value: "", label: "Choose a part" },
									...look.partitions.map((path) => {
										const part = drive.partitions.find((p) => p.path === path);
										return {
											value: path,
											label: [
												deviceName(path),
												part?.label,
												part ? formatSize(part.sizeBytes) : null,
											]
												.filter(Boolean)
												.join(" · "),
										};
									}),
								]}
							/>
						</Field>
					) : null}
					{look.blank ? null : (
						<RadioCards
							name="set-up-mode"
							label="What to do with the files"
							value={mode ?? ""}
							onValueChange={(value) => setMode(value as Mode)}
							options={[
								{
									value: "keep",
									title: "Keep the files",
									desc:
										found.keep ??
										"Your folders stay where they are. Nothing is erased.",
									disabled: found.keep !== null,
								},
								{
									value: "erase",
									title: "Erase and start empty",
									desc: eraseText(drive, look),
								},
							]}
						/>
					)}
				</>
			),
		);

	if (!look) return null;

	// ---- 2: its name ----

	if (step === "name")
		return shell(
			"Set up as data disk",
			<>
				<Button onClick={() => setStep("look")}>Back</Button>
				<Button
					variant="primary"
					disabledReason={
						!nameOk
							? "Give the disk a name of letters, digits, spaces, dots or dashes."
							: askPlain && !plainOk
								? "Tick the box about the encryption first."
								: undefined
					}
					onClick={() => setStep("confirm")}
				>
					Next
				</Button>
			</>,
			<>
				<Field
					label="Name"
					htmlFor="set-up-name"
					help="What neod calls the disk. You can change it later."
				>
					<Input
						id="set-up-name"
						value={name}
						maxLength={DATA_DISK_NAME_MAX}
						autoComplete="off"
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				{askPlain ? (
					<>
						<Banner kind="warn" title="These files stay readable for anybody">
							This server's own disk is encrypted. A disk whose files are kept
							is not: whoever takes it can read them. Only an erased disk can be
							encrypted.
						</Banner>
						<Checkbox
							label="I understand that this disk is not encrypted"
							checked={plainOk}
							onChange={(event) => setPlainOk(event.target.checked)}
						/>
					</>
				) : (
					<p className="dim" data-testid="encryption-note">
						{erases && encrypts === true
							? "The disk will be encrypted, as this server's own disk is. That is always so here."
							: encrypts === false
								? "The disk will not be encrypted: this server's own disk is not either."
								: "neod encrypts an erased disk when this server's own disk is encrypted."}
					</p>
				)}
			</>,
		);

	// ---- 3: what will happen ----

	if (!erases)
		return shell(
			"Set up as data disk",
			<>
				<Button onClick={() => setStep("name")} disabled={busy}>
					Back
				</Button>
				<Button variant="primary" loading={busy} onClick={() => void start()}>
					Use this disk
				</Button>
			</>,
			<>
				<p>
					<b>Nothing is erased.</b>
				</p>
				<Points>
					<li>
						neod first checks the files. If the disk was not shut down cleanly,
						neod first finishes writing what was still waiting.
					</li>
					<li>Then it connects the disk, now and after every restart.</li>
					<li>
						It adds a folder named <b>neod</b> and one small hidden file.
						Nothing else on the disk changes.
					</li>
					<li>
						Your files keep their owners. Some of them may belong to another
						user: those you can perhaps open and not change.
					</li>
				</Points>
				{failed}
			</>,
		);
	return shell(
		"Erase the disk and set it up",
		<>
			<Button onClick={() => setStep("name")} disabled={busy}>
				Back
			</Button>
			<Button
				variant="danger"
				solid
				disabled={!ready}
				loading={busy}
				onClick={() => void start()}
			>
				Erase and use
			</Button>
		</>,
		<>
			{look.blank ? (
				<Banner kind="info" title="There is nothing to lose">
					The disk holds no files. neod prepares it from the start.
				</Banner>
			) : (
				<Banner kind="error" title="Everything on this disk is erased">
					<ul className="ddk-loss" aria-label="What is lost">
						{lossText(drive, look).map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
					neod cannot bring it back.
				</Banner>
			)}
			{look.blank ? null : (
				<Checkbox
					label="I have a copy of what I need, or I do not need it"
					checked={sure}
					disabled={busy}
					onChange={(event) => setSure(event.target.checked)}
				/>
			)}
			<Field
				label={`Type ${phrase} to confirm`}
				htmlFor="set-up-typed"
				help={help}
			>
				<Input
					id="set-up-typed"
					mono
					value={typed}
					placeholder={phrase}
					autoComplete="off"
					autoCapitalize="none"
					spellCheck={false}
					disabled={busy}
					onChange={(event) => setTyped(event.target.value)}
				/>
			</Field>
			{failed}
		</>,
		"alert-triangle",
		true,
	);
}
