import { Banner } from "@/components/ui/banner";
import { ChatImportCard } from "./ChatImport";
import { ClaudeMemCard, importedAll } from "./ClaudeMemImport";
import { MemoryFrame } from "./MemoryFrame";
import { useClaudeMem } from "./queries";

const SUBTITLE =
	"Bring what claude-mem and your web chats already know into neod. Importing again adds only what is new.";

export function ImportPage() {
	const claudeMem = useClaudeMem().data;
	return (
		<MemoryFrame
			section="import"
			title="Import"
			subtitle={SUBTITLE}
			phoneSubtitle={SUBTITLE}
			narrow
		>
			<div className="stack-16">
				{importedAll(claudeMem) ? (
					<Banner kind="success" title="claude-mem is imported">
						Both can run side by side. To keep nothing twice, claude-mem is
						switched off in Claude Code: type /plugin and disable it there.
					</Banner>
				) : null}
				<ClaudeMemCard />
				<ChatImportCard />
				<p className="t12 dim">
					Imported notes were written by a model. neod never shows them as
					something you said. They are found by searching; a session is not told
					them at its start.
				</p>
			</div>
		</MemoryFrame>
	);
}
