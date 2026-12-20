import type { FileExtractResult, FileExtractSkipReason } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Radio } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import type { FilesApi } from "./client";
import { baseName, parentOf } from "./paths";

type Target = "folder" | "here";
type Choice = "replace" | "skip";

/** The name of the folder "Extract into" makes: the zip's name without `.zip`. */
export const folderNameOf = (zipName: string) =>
	zipName.replace(/\.zip$/i, "") || zipName;

/** Is this file name a zip archive. */
export const isZip = (name: string) => /\.zip$/i.test(name);

const REASONS: { reason: FileExtractSkipReason; label: string }[] = [
	{ reason: "link", label: "links" },
	{ reason: "special", label: "special files" },
	{ reason: "macos-metadata", label: "macOS metadata" },
	{ reason: "name", label: "names that are not UTF-8" },
];

type Step =
	| { kind: "form" }
	| { kind: "conflicts"; list: string[]; total: number }
	| { kind: "done"; result: Extract<FileExtractResult, { status: "done" }> };

const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

function Summary({
	result,
}: {
	result: Extract<FileExtractResult, { status: "done" }>;
}) {
	const groups = REASONS.map(({ reason, label }) => ({
		label,
		names: result.skipped.filter((s) => s.reason === reason).map((s) => s.name),
	})).filter((g) => g.names.length > 0);
	const unlisted = result.skippedTotal - result.skipped.length;
	return (
		<>
			<p style={{ fontSize: 13, lineHeight: 1.55 }}>
				Extracted {plural(result.files, "file", "files")} and{" "}
				{plural(result.dirs, "folder", "folders")} into{" "}
				<b className="mono">{baseName(result.dir)}</b>.
			</p>
			{result.replaced > 0 ? (
				<p className="muted" style={{ fontSize: 13 }}>
					{plural(result.replaced, "item", "items")} replaced.
				</p>
			) : null}
			{result.kept > 0 ? (
				<p className="muted" style={{ fontSize: 13 }}>
					{result.kept} existing kept.
				</p>
			) : null}
			{result.skippedTotal > 0 ? (
				<>
					<p style={{ fontSize: 13, marginTop: 12 }}>
						{plural(result.skippedTotal, "entry was", "entries were")} not
						extracted:
					</p>
					<ul className="fb-bulk-names">
						{groups.map((g) => (
							<li key={g.label}>
								<b>{g.label}</b> ({g.names.length}):{" "}
								<span className="mono">{g.names.join(", ")}</span>
							</li>
						))}
					</ul>
					{unlisted > 0 ? (
						<p className="muted" style={{ fontSize: 12.5 }}>
							and {unlisted} more that are not listed.
						</p>
					) : null}
				</>
			) : null}
		</>
	);
}

/**
 * Asks what to do with a `.zip`: after it was uploaded ("Extract into <name>/", "Extract here" or keep it) or from the
 * row menu of the Files app (a folder or here, and whether to delete the zip afterwards). The call runs with
 * `onConflict: "ask"` first: names that already exist are listed and the person picks Replace or Skip existing.
 * `onChanged` gets the folders whose lists are out of date.
 */
export function ExtractDialog({
	path,
	afterUpload,
	api,
	onChanged,
	onClose,
}: {
	/** The zip's path. */
	path: string;
	/** Just uploaded: the zip is deleted after a successful extract, and the choice is made with the three buttons. */
	afterUpload: boolean;
	api: FilesApi;
	onChanged: (dirs: string[]) => void;
	onClose: () => void;
}) {
	const name = baseName(path);
	const folder = folderNameOf(name);
	const [target, setTarget] = useState<Target>("folder");
	const [removeZip, setRemoveZip] = useState(afterUpload);
	const [step, setStep] = useState<Step>({ kind: "form" });
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const run = async (
		to: Target,
		remove: boolean,
		onConflict: "ask" | Choice,
	) => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await api.extract({
				path,
				target: to,
				onConflict,
				removeZip: remove,
			});
			if (result.status === "conflicts") {
				setTarget(to);
				setRemoveZip(remove);
				setStep({
					kind: "conflicts",
					list: result.conflicts,
					total: result.total,
				});
				return;
			}
			onChanged([parentOf(path), result.dir]);
			setStep({ kind: "done", result });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const footer =
		step.kind === "done" ? (
			<Button variant="primary" onClick={onClose}>
				Done
			</Button>
		) : step.kind === "conflicts" ? (
			<>
				<Button onClick={onClose}>Cancel</Button>
				<Button
					onClick={() => void run(target, removeZip, "skip")}
					disabled={busy}
				>
					Skip existing
				</Button>
				<Button
					variant="danger"
					solid
					onClick={() => void run(target, removeZip, "replace")}
					disabled={busy}
				>
					Replace
				</Button>
			</>
		) : afterUpload ? (
			<>
				<Button onClick={onClose} disabled={busy}>
					Keep as .zip
				</Button>
				<Button onClick={() => void run("here", true, "ask")} disabled={busy}>
					Extract here
				</Button>
				<Button
					variant="primary"
					loading={busy}
					onClick={() => void run("folder", true, "ask")}
				>
					Extract into {folder}/
				</Button>
			</>
		) : (
			<>
				<Button onClick={onClose} disabled={busy}>
					Cancel
				</Button>
				<Button
					variant="primary"
					loading={busy}
					onClick={() => void run(target, removeZip, "ask")}
				>
					Extract
				</Button>
			</>
		);

	let body: React.ReactNode;
	if (step.kind === "done") {
		body = <Summary result={step.result} />;
	} else if (step.kind === "conflicts") {
		body = (
			<>
				<p style={{ fontSize: 13, lineHeight: 1.55 }}>
					{plural(
						step.total,
						"name in the archive exists",
						"names in the archive exist",
					)}{" "}
					already. Replace them, or keep the existing ones and extract the rest.
				</p>
				<ul className="fb-bulk-names mono">
					{step.list.map((item) => (
						<li key={item}>{item}</li>
					))}
				</ul>
				{step.total > step.list.length ? (
					<p className="muted" style={{ fontSize: 12.5 }}>
						and {step.total - step.list.length} more
					</p>
				) : null}
				{error ? <Banner kind="error">{error}</Banner> : null}
			</>
		);
	} else {
		body = (
			<>
				{afterUpload ? (
					<p style={{ fontSize: 13, lineHeight: 1.55 }}>
						<b className="mono">{name}</b> is uploaded. Extract it now, or keep
						it as it is.
					</p>
				) : (
					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (!busy) void run(target, removeZip, "ask");
						}}
					>
						<div style={{ display: "grid", gap: 8 }}>
							<Radio
								name="fb-extract-target"
								label={`Extract into ${folder}/`}
								checked={target === "folder"}
								onChange={() => setTarget("folder")}
							/>
							<Radio
								name="fb-extract-target"
								label="Extract here"
								checked={target === "here"}
								onChange={() => setTarget("here")}
							/>
							<Checkbox
								label="Delete the .zip afterwards"
								checked={removeZip}
								onChange={(event) => setRemoveZip(event.target.checked)}
							/>
						</div>
					</form>
				)}
				{error ? <Banner kind="error">{error}</Banner> : null}
			</>
		);
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Extract ${name}`}
			size="sm"
			footer={footer}
		>
			{body}
		</Dialog>
	);
}
