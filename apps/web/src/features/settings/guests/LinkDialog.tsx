import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { copyText } from "@/lib/hooks";
import "./guests.css";
import { firstName } from "./model";

/**
 * An invitation link, shown this one time. It lives in the state of whoever opened this and nowhere else: no query
 * cache, no toast, no log, no address.
 */
export function LinkDialog({
	name,
	url,
	onClose,
}: {
	name: string;
	url: string;
	onClose: () => void;
}) {
	const [copied, setCopied] = useState<boolean>();
	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={`Link for ${firstName(name)}`}
			subtitle="Works once, for 3 days."
			icon="link"
			size="sm"
			footer={
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			}
		>
			<p style={{ fontSize: 13, lineHeight: 1.55 }}>
				Send it to {name} yourself, in a message or an e-mail. neod shows it
				only now.
			</p>
			<div className="gs-link">
				<code>{url}</code>
				<button
					type="button"
					className="icon-btn"
					aria-label="Copy the link"
					onClick={async () => setCopied(await copyText(url))}
				>
					<Icon name={copied ? "check" : "copy"} />
				</button>
			</div>
			{/* the button says it with its icon alone */}
			<span className="sr-only" role="status">
				{copied ? "Copied" : ""}
			</span>
			{copied === false ? (
				<p className="gs-note" role="status">
					Could not copy it. Select the link and copy it yourself.
				</p>
			) : null}
			<p className="gs-note">It works at home and over Tailscale.</p>
		</Dialog>
	);
}
