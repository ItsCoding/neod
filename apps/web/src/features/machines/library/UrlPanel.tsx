import { IsoName } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import {
	FullAccessOnly,
	useJobRefusal,
} from "@/features/access/FullAccessOnly";
import { messageOf } from "@/features/machines/detail/queries";
import { suggestIsoName } from "@/features/machines/library/UploadPanel";
import { isoListKey } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { useWindowCloseGuard } from "@/lib/window";

/** A library name from the last segment of an address; empty when the address has none. */
export function nameFromUrl(address: string): string {
	try {
		const last = new URL(address).pathname.split("/").filter(Boolean).at(-1);
		return last ? suggestIsoName(decodeURIComponent(last)) : "";
	} catch {
		return "";
	}
}

const isWebAddress = (address: string): boolean => {
	try {
		const url = new URL(address);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
};

/**
 * "From URL": the server downloads the file (`iso.download`). It refuses addresses that lead into the host or the
 * LAN unless the owner ticks the box; the progress comes from the job.
 */
export function UrlPanel({
	box,
	onDone,
}: {
	/** The box whose library the file goes into; none means this server. */
	box?: string;
	onDone: (name: string) => void;
}) {
	const [url, setUrl] = useState("");
	const [name, setName] = useState("");
	const [nameTouched, setNameTouched] = useState(false);
	const [sha256, setSha256] = useState("");
	const [allowLan, setAllowLan] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const refused = useJobRefusal("iso.download");
	// The download job: its state until it ends, then the library is read again. The watch ends with this panel: closing the dialog
	// before the job ends leaves the list to its own next read (listed in the report as an open item).
	const { job } = useWatchJob(jobId, {
		invalidate: [isoListKey],
		onDone: (ended) => {
			if (ended.state === "succeeded") onDone(name);
		},
	});

	const changeUrl = (value: string) => {
		setUrl(value);
		if (!nameTouched) setName(nameFromUrl(value));
	};
	const urlProblem =
		url && !isWebAddress(url) ? "Enter an http:// or https:// address." : null;
	const nameProblem =
		name && !IsoName.safeParse(name).success
			? "Use letters, digits, dots, dashes and underscores. Start with a letter or a digit."
			: null;
	const shaProblem =
		sha256 && !/^[A-Fa-f0-9]{64}$/.test(sha256.trim())
			? "A SHA-256 checksum is 64 hexadecimal characters."
			: null;
	const running =
		job !== null && (job.state === "queued" || job.state === "running");
	const failed = job?.state === "failed" || job?.state === "interrupted";
	// In a desktop window, closing while the host downloads asks first: the download goes on, its progress would not show.
	useWindowCloseGuard(
		running
			? "A download is running. It continues on the host, but this window will not show its progress."
			: null,
		// the download goes on without this page: a link or a tab loses nothing
		"safe",
	);
	const ready =
		isWebAddress(url) &&
		name !== "" &&
		!nameProblem &&
		!shaProblem &&
		!busy &&
		!running;

	async function start() {
		setBusy(true);
		setError(null);
		setJobId(null);
		try {
			const result = await trpcClient.iso.download.mutate({
				url: url.trim(),
				name,
				allowLan,
				...(sha256.trim() ? { sha256: sha256.trim().toLowerCase() } : {}),
				...(box ? { box } : {}),
			});
			setJobId(result.jobId);
		} catch (failure) {
			setError(messageOf(failure, "The download could not be started."));
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="stack-16">
			<Field
				label="Address"
				htmlFor="url-address"
				error={urlProblem ?? undefined}
				help="neod downloads the file itself, so it needs to reach the address from the host."
			>
				<Input
					id="url-address"
					name="url"
					mono
					placeholder="https://example.org/debian-13-netinst.iso"
					autoComplete="off"
					value={url}
					disabled={running}
					invalid={Boolean(urlProblem)}
					onChange={(event) => changeUrl(event.target.value)}
				/>
			</Field>
			<Field
				label="Name in the library"
				htmlFor="url-name"
				error={nameProblem ?? undefined}
			>
				<Input
					id="url-name"
					name="name"
					mono
					value={name}
					disabled={running}
					invalid={Boolean(nameProblem)}
					onChange={(event) => {
						setNameTouched(true);
						setName(event.target.value);
					}}
				/>
			</Field>
			<Field
				label="SHA-256 checksum"
				htmlFor="url-sha"
				optional
				error={shaProblem ?? undefined}
			>
				<Input
					id="url-sha"
					name="sha256"
					mono
					autoComplete="off"
					value={sha256}
					disabled={running}
					invalid={Boolean(shaProblem)}
					onChange={(event) => setSha256(event.target.value)}
				/>
			</Field>
			{!sha256.trim() ? (
				<Banner kind="warn" title="No checksum">
					Without a checksum neod cannot tell whether the file is the one the
					publisher made. Paste the checksum from the download page when there
					is one.
				</Banner>
			) : null}
			<Checkbox
				label="Allow a LAN address"
				desc="Needed for a server in your own network. Addresses of this host itself are never allowed."
				checked={allowLan}
				disabled={running}
				onChange={(event) => setAllowLan(event.target.checked)}
			/>

			{running ? (
				<Progress
					value={job?.progress ?? 0}
					max={100}
					indeterminate={job?.progress == null}
					label={
						job?.steps.find((s) => s.state === "running")?.label ??
						"Downloading"
					}
					right={job?.message ?? ""}
				/>
			) : null}
			{error ? (
				<Banner kind="error" title="Could not start the download">
					{error}
				</Banner>
			) : null}
			{failed ? (
				<Banner kind="error" title="The download failed">
					{job?.message || "The download did not finish."}
				</Banner>
			) : null}

			<div className="row g8 wrap-f">
				<Button
					variant="primary"
					icon="download"
					disabled={!ready}
					onClick={() => void start()}
				>
					{failed ? "Try again" : "Download"}
				</Button>
				{running && jobId && !refused ? (
					<Button
						variant="ghost"
						onClick={() => void trpcClient.jobs.cancel.mutate({ id: jobId })}
					>
						Cancel download
					</Button>
				) : null}
			</div>
			{running && refused ? <FullAccessOnly>{refused}</FullAccessOnly> : null}
		</div>
	);
}
