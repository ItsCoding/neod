// A page holds what any device or an older neod wrote into it. A block that cannot be drawn says so in its own place,
// and whatever goes wrong outside the blocks is said in the page's place. Neither writes anything.
import {
	type PlateElementProps,
	useEditorRef,
	useReadOnly,
} from "platejs/react";
import { Component, type ComponentType, type ReactNode } from "react";

import { Button } from "@/features/notes/editor/ui/button";
import "./text.css";

/** Tries again when what it shows is another thing than what failed. */
class Catch extends Component<
	{ of: unknown; fallback: ReactNode; children: ReactNode },
	{ failed: boolean; of: unknown }
> {
	state = { failed: false, of: this.props.of };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	static getDerivedStateFromProps(
		props: { of: unknown },
		state: { failed: boolean; of: unknown },
	) {
		return props.of === state.of ? null : { failed: false, of: props.of };
	}

	render() {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}

/** What stands for a block that cannot be shown. The editor's own children stay, so that the cursor finds its way. */
export function Broken({ attributes, children, element }: PlateElementProps) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const Tag = editor.api.isInline(element) ? "span" : "div";
	return (
		<Tag {...attributes} className="nt-broken">
			<span className="nt-broken-note" contentEditable={false}>
				This block cannot be shown.
				{readOnly ? null : (
					<Button
						aria-label="Delete the block"
						className="h-6 px-2"
						onClick={() => {
							const at = editor.api.findPath(element);
							if (!at) return;
							editor.tf.deselect();
							editor.tf.removeNodes({ at });
						}}
						variant="outline"
					>
						Delete
					</Button>
				)}
			</span>
			<span className="nt-folded">
				<Catch fallback={null} of={element}>
					{children}
				</Catch>
			</span>
		</Tag>
	);
}

/** The component of a block, inside a boundary of its own. */
export function guarded<P extends PlateElementProps>(Drawn: ComponentType<P>) {
	return function Guarded(props: P) {
		return (
			<Catch fallback={<Broken {...props} />} of={props.element}>
				<Drawn {...props} />
			</Catch>
		);
	};
}

export function PageGuard({
	children,
	onHistory,
}: {
	children: ReactNode;
	onHistory?: () => void;
}) {
	return (
		<Catch
			fallback={
				<div className="nt-broken-page" role="alert">
					<p>
						<strong>This page cannot be shown.</strong> Nothing in it was
						changed. An earlier version of it can be brought back under Version
						history.
					</p>
					{onHistory ? (
						<Button onClick={onHistory} variant="outline">
							Version history
						</Button>
					) : null}
				</div>
			}
			of={null}
		>
			{children}
		</Catch>
	);
}
