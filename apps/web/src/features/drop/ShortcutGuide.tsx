import { Banner } from "@/components/ui/banner";
import { CopyField, Field } from "@/components/ui/fields";

/** The address of the inbox the Shortcut posts to: the panel's internal (LAN or Tailscale) name, never the tunnel's. */
export function inboxUrl(host: string | undefined): string {
	// The protocol of this page: a panel opened over plain http (a dev server) has no https inbox.
	return `${window.location.protocol}//${host ?? window.location.host}/api/drop/inbox`;
}

/**
 * Step by step: how to build the iOS Shortcut "Send to neo Drop". It posts a form to the inbox with an upload-only token, which
 * can do nothing else (not read the history, not use MCP). `token` is the one just made, or a placeholder.
 */
export function ShortcutGuide({
	host,
	token,
}: {
	/** The panel's internal host name (from the gateway), when it is known. */
	host?: string;
	token?: string;
}) {
	const url = inboxUrl(host);
	return (
		<div className="drp-guide">
			<ol className="drp-steps">
				<li>Make an upload-only token above and keep it: it is shown once.</li>
				<li>
					On the iPhone open <b>Shortcuts</b> and make a new shortcut called{" "}
					<b>Send to neod Drop</b>. In its details switch on{" "}
					<b>Show in Share Sheet</b> and let it receive <b>Any</b> input.
				</li>
				<li>
					Add the action <b>Get Contents of URL</b>. Set the URL to the address
					below, the method to <b>POST</b> and the request body to <b>Form</b>.
				</li>
				<li>
					Add a header <b>Authorization</b> with the value{" "}
					<code>Bearer {token ?? "neo_…"}</code>.
				</li>
				<li>
					Add a form field of type <b>File</b>, name it <code>file</code> and
					give it the <b>Shortcut Input</b>. (For a link or a text use a{" "}
					<b>Text</b> field named <code>url</code> or <code>text</code>.)
				</li>
				<li>
					Share a photo or a file, choose <b>Send to neod Drop</b>, and it is in
					the history.
				</li>
			</ol>
			<Field label="Address" help="POST, form data, Authorization header.">
				<CopyField value={url} label="Address" />
			</Field>
			{host ? null : (
				<Banner kind="info" title="Use the panel's LAN or Tailscale name">
					The address above uses the name this page was opened with. The inbox
					is served on the LAN and over Tailscale only, never through the
					Cloudflare tunnel.
				</Banner>
			)}
		</div>
	);
}
