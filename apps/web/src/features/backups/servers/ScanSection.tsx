import type { ScanFound, ServerView } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { timeAgo } from "../shell/format";
import { backUpAllWords, scanWhen } from "./model";
import { useServerActions } from "./queries";

/** One thing the scan found (a compose project or a container): its title, what Coolify says about it, its ID dimmed, and what can be done with it. */
function Found({
	found,
	actions,
}: {
	found: ScanFound;
	actions: React.ReactNode;
}) {
	return (
		<li className="bk-found" data-testid="bk-found">
			<div className="bk-found-t">
				<b>{found.title}</b>
				{found.kind === "container" ? (
					<span className="bk-found-s" data-testid="bk-found-kind">
						Container started without Compose
						{found.subtitle ? ` · ${found.subtitle}` : ""}
					</span>
				) : found.subtitle ? (
					<span className="bk-found-s">{found.subtitle}</span>
				) : null}
				{found.title !== found.name ? (
					<span className="bk-found-s dim mono">{found.name}</span>
				) : null}
			</div>
			<div className="bk-found-a">{actions}</div>
		</li>
	);
}

/**
 * "What is not backed up" in the details of a saved server (S1): the newest scan, what it found that has no item and is not
 * ignored, with Back up and Ignore for each and one button for all of it, the ignored ones with Undo, and Scan now.
 */
export function ScanSection({
	server,
	onError,
}: {
	server: ServerView;
	onError: (text: string | undefined) => void;
}) {
	const toast = useToast();
	const { scan, ignore, backUpFound } = useServerActions();
	const found = server.scan;
	const busy = scan.isPending || ignore.isPending || backUpFound.isPending;

	const attempt = async (
		what: () => Promise<unknown>,
		done?: (result: unknown) => string,
	) => {
		onError(undefined);
		try {
			const result = await what();
			if (done) toast(done(result), { kind: "success" });
		} catch (cause) {
			onError(errorText(cause));
		}
	};
	const backUp = (entries: ScanFound[], all: boolean) =>
		attempt(
			() =>
				backUpFound.mutateAsync({
					id: server.id,
					...(all
						? {}
						: { names: entries.map((e) => ({ kind: e.kind, name: e.name })) }),
				}),
			// what the server made now, not what the stored scan said: it may have been added elsewhere in the meantime
			(result) => {
				const made = (result as { made?: string[] } | undefined)?.made?.length;
				if (made === 0) return "Nothing new to add: it is backed up already";
				return all
					? "Everything found is added; the first backups are running"
					: `${entries[0]?.title} is added; its first backup is running`;
			},
		);

	return (
		<>
			<p className="bk-q">What is not backed up</p>
			<p className="bk-help">{scanWhen()}</p>
			{found?.error ? (
				<Banner kind="warn">Last scan failed: {found.error}</Banner>
			) : null}
			{found?.warning ? (
				<Banner kind="warn">
					{found.warning}. Docker on the server would not show their volumes, so
					they cannot be added until it does.
				</Banner>
			) : null}
			{found ? (
				<p className="bk-p dim">Last scan {timeAgo(found.at)}.</p>
			) : (
				<p className="bk-p dim">Not scanned yet.</p>
			)}
			{found && found.new.length > 0 ? (
				<ul className="bk-found-list" data-testid="bk-found-new">
					{found.new.map((f) => (
						<Found
							key={`${f.kind}:${f.name}`}
							found={f}
							actions={
								<>
									<Button
										size="sm"
										icon="plus"
										disabled={busy}
										aria-label={`Back up ${f.title}`}
										onClick={() => void backUp([f], false)}
									>
										Back up
									</Button>
									<Button
										size="sm"
										disabled={busy}
										aria-label={`Ignore ${f.title}`}
										onClick={() =>
											void attempt(() =>
												ignore.mutateAsync({
													id: server.id,
													entry: { kind: f.kind, name: f.name },
													ignore: true,
												}),
											)
										}
									>
										Ignore
									</Button>
								</>
							}
						/>
					))}
				</ul>
			) : found && !found.error ? (
				<p className="bk-p">Everything found is backed up or ignored.</p>
			) : null}
			<div className="bk-test">
				{found && found.new.length > 0 ? (
					<Button
						variant="primary"
						icon="check"
						loading={backUpFound.isPending}
						disabled={busy}
						onClick={() => void backUp(found.new, true)}
					>
						{backUpAllWords(found.new.length)}
					</Button>
				) : null}
				<Button
					icon="refresh"
					loading={scan.isPending}
					disabled={busy}
					onClick={() => void attempt(() => scan.mutateAsync(server.id))}
				>
					Scan now
				</Button>
			</div>
			{found && found.ignored.length > 0 ? (
				<>
					<p className="bk-q">Ignored</p>
					<ul className="bk-found-list" data-testid="bk-found-ignored">
						{found.ignored.map((f) => (
							<Found
								key={`${f.kind}:${f.name}`}
								found={f}
								actions={
									<Button
										size="sm"
										disabled={busy}
										aria-label={`Stop ignoring ${f.title}`}
										onClick={() =>
											void attempt(() =>
												ignore.mutateAsync({
													id: server.id,
													entry: { kind: f.kind, name: f.name },
													ignore: false,
												}),
											)
										}
									>
										Undo
									</Button>
								}
							/>
						))}
					</ul>
				</>
			) : null}
		</>
	);
}
