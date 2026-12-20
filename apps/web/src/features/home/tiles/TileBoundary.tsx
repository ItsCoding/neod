import { Component, type ReactNode } from "react";

/**
 * One tile that cannot be drawn must not take the Overview with it: the tile says so and the rest stays. It tries again when the
 * tile's size or settings change (`resetKey`).
 */
export class TileBoundary extends Component<
	{ children: ReactNode; resetKey?: string },
	{ failed: boolean; key?: string | undefined }
> {
	state: { failed: boolean; key?: string | undefined } = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	static getDerivedStateFromProps(
		props: { resetKey?: string },
		state: { failed: boolean; key?: string | undefined },
	) {
		return props.resetKey !== state.key
			? { failed: false, key: props.resetKey }
			: null;
	}

	render() {
		if (this.state.failed)
			return (
				<div className="hm-body">
					<p className="hm-empty">This tile could not be drawn.</p>
				</div>
			);
		return this.props.children;
	}
}
