import type { MemoryPageChoice } from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { memorySize, plural } from "./model";
import {
	PageChoices,
	type PageCounts,
	PagesLine,
	usePageChoice,
} from "./pages/delete-pages";

/** Said before every deletion: what is still there afterwards, and for how long. */
export const BACKUP_NOTE =
	"They are gone from the search at once. Older encrypted backups still contain them until those backups expire. Restoring a backup does not bring them back.";

/**
 * One final action: it may ask for the password, shows a failure where it was asked, and closes when it is done.
 */
function useFinal(run: () => Promise<unknown>, onDone: () => void) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const go = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(run);
			onDone();
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
			setBusy(false);
		}
	};
	return { busy, error, go };
}

const Failure = ({ error }: { error: string | undefined }) =>
	error ? (
		<Banner kind="error" title="Not done">
			{error}
		</Banner>
	) : null;

const OWN_STAYS = "A file you changed or replaced since stays.";
const reported = (what: string, wrote: string) =>
	`The timeline and usage numbers ${what} too, and the files ${wrote} into Agent files. ${OWN_STAYS}`;

/**
 * What a deletion takes besides conversations and facts, said in every dialog that deletes: the timeline and the files in
 * Agent files. By age only conversations go. `computers`: some computers' part of one project.
 */
export const ALSO_GOES = {
	project: reported("computers reported about it go", "they wrote"),
	computers: reported("they reported about it go", "they wrote"),
	device: reported("this computer reported go", "it wrote"),
	everything: reported("computers reported go", "they wrote"),
};

/** "Delete conversations": what goes, and what stays. With `typed` the word `delete` has to be written first. */
export function DeleteDialog({
	title,
	sessions,
	bytes,
	facts,
	notes = 0,
	summaries = 0,
	paragraphs,
	pages,
	mine,
	taken,
	choose = false,
	whole,
	note,
	typed,
	run,
	onClose,
	onDone = onClose,
}: {
	title: string;
	sessions: number;
	bytes: number;
	/** The facts that go with them; absent where neod does not say, or where facts stay. */
	facts?: number;
	/** The running and imported notes and summaries that go with them. */
	notes?: number;
	summaries?: number;
	/** What of the written pages goes, as neod counts it. */
	paragraphs?: number;
	pages?: number;
	mine?: number;
	taken?: number;
	/** The whole of a project or everything goes: the owner chooses about their own words. */
	choose?: boolean;
	/** The deletion takes a whole project, so also what the owner wrote about it. */
	whole?: boolean;
	note?: string;
	typed?: boolean;
	run: (choice: MemoryPageChoice) => Promise<unknown>;
	onClose: () => void;
	onDone?: () => void;
}) {
	const [word, setWord] = useState("");
	const counts: PageCounts = { paragraphs, pages, mine, taken };
	const choice = usePageChoice(counts, choose);
	const { busy, error, go } = useFinal(() => run(choice.choice), onDone);
	const written = notes > 0 || summaries > 0;
	/** No conversation goes, only what was made or written of them. */
	const without = sessions === 0 && (Boolean(facts) || written);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			icon="trash"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						loading={busy}
						disabled={typed && word.trim().toLowerCase() !== "delete"}
						onClick={() => void go()}
					>
						{without
							? facts
								? "Delete the facts"
								: "Delete the notes"
							: `Delete ${plural(sessions, "session")}`}
					</Button>
				</>
			}
		>
			<p className="mm-p">This deletes</p>
			<ul className="mm-goes">
				<li>
					<Icon name="message-square" size="sm" />
					<span>
						{without
							? "No conversations are kept"
							: `Conversations: ${plural(sessions, "session")}, ${memorySize(bytes)}`}
					</span>
				</li>
				{written ? (
					<li>
						<Icon name="notebook" size="sm" />
						<span>
							Notes: {notes.toLocaleString("en-GB")} and{" "}
							{plural(summaries, "summary", "summaries")}
						</span>
					</li>
				) : null}
				{facts === undefined ? null : (
					<li>
						<Icon name="diamond" size="sm" />
						<span>
							{whole
								? `Facts: ${facts}, also those you wrote or said`
								: `Facts drawn from them: ${facts}`}
						</span>
					</li>
				)}
				<li>
					<Icon name="search" size="sm" />
					<span>Their part of the search index</span>
				</li>
				<PagesLine counts={counts} />
			</ul>
			<PageChoices counts={counts} choose={choose} state={choice} />
			{facts !== undefined && !whole ? (
				<p className="mm-p">
					What you wrote in neod or asked it to remember stays.
				</p>
			) : null}
			{note ? <p className="mm-p">{note}</p> : null}
			<p className="mm-p">{BACKUP_NOTE}</p>
			{typed ? (
				<div className="field mm-type">
					<label className="label" htmlFor="mm-confirm-delete">
						Type <i className="m">delete</i> to confirm
					</label>
					<Input
						id="mm-confirm-delete"
						className="mono"
						autoComplete="off"
						value={word}
						onChange={(event) => setWord(event.target.value)}
					/>
				</div>
			) : null}
			<Failure error={error} />
		</Dialog>
	);
}

export function ForgetDialog({
	name,
	facts,
	paragraphs,
	pages,
	mine,
	taken,
	run,
	onClose,
	onDone,
}: {
	name: string;
	/** How many facts neod holds about it, where it says. */
	facts?: number;
	/** What of the written pages goes, as neod counts it. */
	paragraphs?: number;
	pages?: number;
	mine?: number;
	taken?: number;
	run: (choice: MemoryPageChoice) => Promise<unknown>;
	onClose: () => void;
	onDone: () => void;
}) {
	const counts: PageCounts = { paragraphs, pages, mine, taken };
	const choice = usePageChoice(counts, true);
	const { busy, error, go } = useFinal(() => run(choice.choice), onDone);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Forget ${name}?`}
			icon="trash"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						loading={busy}
						onClick={() => void go()}
					>
						Forget project
					</Button>
				</>
			}
		>
			<p className="mm-p">
				Everything about this project goes: its conversations,
				{facts ? ` its ${plural(facts, "fact")} (also those you wrote),` : ""}{" "}
				its name, its folder and every answer. The computers ask again the next
				time it is opened. A “No on all computers” is gone too.
			</p>
			{counts.paragraphs ? (
				<ul className="mm-goes">
					<PagesLine counts={counts} />
				</ul>
			) : null}
			<PageChoices counts={counts} choose state={choice} />
			<p className="mm-p">{ALSO_GOES.project}</p>
			<p className="mm-p">
				Older encrypted backups still contain it until those backups expire.
			</p>
			<Failure error={error} />
		</Dialog>
	);
}

/** After a Yes turned into something else and something of that computer is stored. Closing it keeps everything. */
/** The exception to a later No: what a session wrote into "Agent files" is a file of the owner's, and stays. */
export function AgentFilesStay({ count }: { count: number }) {
	const [files, stay, them] =
		count === 1
			? ["1 Agent file", "It stays", "it"]
			: [`${count} Agent files`, "They stay", "them"];
	return (
		<p className="mm-p t12">
			{files} came from this project. {stay}, and a computer you let read Agent
			files can still read {them}. <a href="/memory/files">Show Agent files</a>
		</p>
	);
}

export function KeepDialog({
	name,
	computers,
	holds,
	agentFiles,
	onDelete,
	onKeep,
	onClose,
}: {
	name: string;
	computers: string[];
	/** "3 sessions (2.1 MB) from laptop". */
	holds: string;
	/** How many files of "Agent files" came from the project. */
	agentFiles: number;
	onDelete: () => void;
	onKeep: () => void;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Keep or delete what is stored?"
			subtitle={`${computers.join(" and ")} ${computers.length === 1 ? "has" : "have"} stopped sending ${name}.`}
			icon="database"
			size="sm"
			footer={
				<>
					<Button variant="danger" onClick={onDelete}>
						Delete…
					</Button>
					<Button variant="primary" data-autofocus onClick={onKeep}>
						Keep
					</Button>
				</>
			}
		>
			<p className="mm-p">
				neod holds {holds}. Kept conversations can still be searched. Nothing
				new arrives from {computers.join(" or ")} either way.
			</p>
			{agentFiles > 0 ? <AgentFilesStay count={agentFiles} /> : null}
			<p className="mm-p dim t12">
				If you close this, everything is kept until you answer.
			</p>
		</Dialog>
	);
}

/** A question with one primary button, for what can be undone. */
export function AskDialog({
	title,
	subtitle,
	icon,
	confirm,
	onConfirm,
	onClose,
	children,
}: {
	title: string;
	subtitle?: string;
	icon: "server" | "hard-drive";
	confirm: string;
	onConfirm: () => void;
	onClose: () => void;
	children: ReactNode;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={title}
			subtitle={subtitle}
			icon={icon}
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" onClick={onConfirm}>
						{confirm}
					</Button>
				</>
			}
		>
			{children}
		</Dialog>
	);
}
