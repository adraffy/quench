// Keeps what was clicked where it is on screen when the click changes the page above it. (The browser
// holds the topmost visible thing in place instead, and what was clicked jumps away.)

import type { MouseEvent } from "react";
import { useLayoutEffect, useRef } from "react";

/** For the `onClickCapture` of what holds the controls, in the component whose state they change. */
export function useStayPut(): (e: MouseEvent) => void {
	const clicked = useRef<{ el: Element; top: number }>(undefined);
	useLayoutEffect(() => {
		if (!clicked.current) return;
		const { el, top } = clicked.current;
		clicked.current = undefined;
		if (el.isConnected) window.scrollBy({ top: el.getBoundingClientRect().top - top, behavior: "instant" });
	});
	return (e) => {
		const el = e.target as Element;
		const now = (clicked.current = { el, top: el.getBoundingClientRect().top });
		// a click that changed nothing must not move the page at some later render
		requestAnimationFrame(() => {
			if (clicked.current === now) clicked.current = undefined;
		});
	};
}
