import {
	MountName,
	type MountPurpose,
	NfsExport,
	NfsServer,
	NfsVersion,
	type StorageTestResult,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/features/machines/format";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { offeredPurposes, PURPOSE_LABEL } from "./MountCard";
import { MOUNTS_KEY } from "./queries";

/** NFS v3 first: most NAS devices speak nothing newer. The others stay for servers that do. */
const VERSIONS: { value: NfsVersion; label: string }[] = [
	{ value: "3", label: "NFS v3 (most NAS devices)" },
	{ value: "4.2", label: "NFS v4.2" },
	{ value: "4.1", label: "NFS v4.1" },
	{ value: "4", label: "NFS v4" },
];

export const NAME_HINT =
	"Use lower-case letters and digits, starting with a letter (31 characters at most).";
export const SERVER_HINT =
	"Enter a host name in lower case or an IPv4 address, for example 192.168.1.20.";
export const EXPORT_HINT =
	"Enter the export path as the NAS shows it, for example /volume1/neo (letters, digits, . _ - and / only, no “..”).";

const check = {
	name: (v: string) => (MountName.safeParse(v).success ? undefined : NAME_HINT),
	server: (v: string) =>
		NfsServer.safeParse(v).success ? undefined : SERVER_HINT,
	export: (v: string) =>
		NfsExport.safeParse(v).success ? undefined : EXPORT_HINT,
};

function resultText(result: StorageTestResult): string {
	const parts = [result.message];
	if (result.freeBytes !== null)
		parts.push(`${formatBytes(result.freeBytes)} free`);
	if (result.ownerUid !== null)
		parts.push(`files appear as user ${result.ownerUid}`);
	return parts.join(" · ");
}

/** Adds a share: asks for the NAS, tests it with a temporary mount, then writes the units and mounts it. */
export function AddMountDialog({
	features,
	onClose,
}: {
	features?: readonly string[];
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [name, setName] = useState("nas");
	const [server, setServer] = useState("");
	const [exportPath, setExportPath] = useState("");
	const [version, setVersion] = useState<NfsVersion>("3");
	const [readOnly, setReadOnly] = useState(false);
	const [purposes, setPurposes] = useState<MountPurpose[]>([]);
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState<"test" | "add">();
	const [error, setError] = useState<string>();
	const [tested, setTested] = useState<StorageTestResult>();

	const errors = {
		name: check.name(name),
		server: check.server(server),
		export: check.export(exportPath),
	};
	const invalid = Boolean(errors.name || errors.server || errors.export);

	const test = async () => {
		setAttempted(true);
		if (errors.server || errors.export) return;
		setBusy("test");
		setError(undefined);
		setTested(undefined);
		try {
			setTested(
				await retryAfterConfirm(() =>
					trpcClient.storage.mounts.test.mutate({
						server,
						export: exportPath,
						version,
					}),
				),
			);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(undefined);
		}
	};

	const add = async () => {
		setAttempted(true);
		if (invalid) return;
		setBusy("add");
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.storage.mounts.add.mutate({
					spec: { name, server, export: exportPath, version, readOnly },
					purposes,
				}),
			);
			await queryClient.invalidateQueries({ queryKey: MOUNTS_KEY });
			toast(`Added ${name}`, { kind: "success" });
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setBusy(undefined);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Add NAS share"
			subtitle="An NFS export, mounted by neod under /mnt/neo"
			icon="hard-drive"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose} disabled={busy === "add"}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy === "add"}
						disabled={busy === "test"}
						onClick={() => void add()}
					>
						Add and mount
					</Button>
				</>
			}
		>
			<details className="dsk-tips">
				<summary>Tips for NAS devices</summary>
				<p>
					Many NAS devices speak NFS v3 only. Export the folder to this
					host&apos;s IP address only, map all users to one NAS user, and allow
					rpcbind (111), mountd and nfsd (2049) from this host.
				</p>
			</details>
			<Field
				label="Name"
				htmlFor="am-name"
				className="mt16"
				help="The share appears at /mnt/neo/<name>."
				error={attempted ? errors.name : undefined}
			>
				<Input
					id="am-name"
					mono
					value={name}
					invalid={attempted && Boolean(errors.name)}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>
			<div className="form-grid mt16">
				<Field
					label="Server"
					htmlFor="am-server"
					error={attempted ? errors.server : undefined}
				>
					<Input
						id="am-server"
						mono
						placeholder="192.168.1.20 or nas.lan"
						value={server}
						invalid={attempted && Boolean(errors.server)}
						onChange={(event) => {
							setServer(event.target.value);
							setTested(undefined);
						}}
					/>
				</Field>
				<Field
					label="Export path"
					htmlFor="am-export"
					error={attempted ? errors.export : undefined}
				>
					<Input
						id="am-export"
						mono
						placeholder="/volume1/neo"
						value={exportPath}
						invalid={attempted && Boolean(errors.export)}
						onChange={(event) => {
							setExportPath(event.target.value);
							setTested(undefined);
						}}
					/>
				</Field>
			</div>
			<Field label="NFS version" htmlFor="am-version" className="mt16">
				<Select
					id="am-version"
					value={version}
					options={VERSIONS}
					onChange={(event) => {
						setVersion(NfsVersion.parse(event.target.value));
						setTested(undefined);
					}}
				/>
			</Field>
			<div className="mt16">
				<Switch
					label="Read-only"
					desc="neod mounts the share read-only and never writes to it."
					checked={readOnly}
					onChange={(event) => setReadOnly(event.target.checked)}
				/>
			</div>
			<fieldset className="mt16 stack-8">
				<legend className="label">Used for</legend>
				{offeredPurposes(features).map((p) => (
					<Checkbox
						key={p}
						label={PURPOSE_LABEL[p]}
						checked={purposes.includes(p)}
						onChange={(event) =>
							setPurposes((now) =>
								event.target.checked ? [...now, p] : now.filter((x) => x !== p),
							)
						}
					/>
				))}
			</fieldset>
			<div className="row g8 wrap-f mt16">
				<Button
					icon="zap"
					loading={busy === "test"}
					disabled={busy === "add"}
					onClick={() => void test()}
				>
					Test
				</Button>
				{busy !== undefined ? (
					<span className="dim t12" role="status">
						Mounting… up to 30 s
					</span>
				) : null}
			</div>
			{tested ? (
				<Banner
					kind={tested.readable && tested.writable ? "success" : "warn"}
					title={
						tested.readable && tested.writable
							? "The share works"
							: tested.readable
								? "Readable, not writable"
								: "The share could not be used"
					}
				>
					{resultText(tested)}
				</Banner>
			) : null}
			{error ? (
				<Banner kind="error" title="Not done">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}
