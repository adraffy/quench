export type Child = Node | string | number | null | undefined | false | Child[];
type Props = Record<string, unknown> | null | undefined;

const PROPS = new Set(["value", "checked", "disabled", "hidden", "readOnly", "placeholder", "title", "type", "name", "htmlFor", "id"]);

/** Tiny element builder: h("div", { class: "x", onClick }, "text", child). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	if (props) {
		for (const [k, v] of Object.entries(props)) {
			if (v === undefined || v === null || v === false) continue;
			if (k === "class") el.className = String(v);
			else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
			else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
			else if (PROPS.has(k)) (el as unknown as Record<string, unknown>)[k] = v;
			else el.setAttribute(k, v === true ? "" : String(v));
		}
	}
	append(el, children);
	return el;
}

export function append(el: Node, children: Child[]) {
	for (const c of children) {
		if (c === null || c === undefined || c === false) continue;
		if (Array.isArray(c)) append(el, c);
		else el.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
	}
}

export function replace(el: Element, ...children: Child[]) {
	el.replaceChildren();
	append(el, children);
}

export function shortAddr(a: string) {
	return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
	let t: ReturnType<typeof setTimeout> | undefined;
	return (...a: A) => {
		clearTimeout(t);
		t = setTimeout(() => fn(...a), ms);
	};
}

export const store = {
	get<T>(key: string): T | undefined {
		try {
			const s = localStorage.getItem(`quench:${key}`);
			return s ? JSON.parse(s) : undefined;
		} catch {
			return undefined;
		}
	},
	set(key: string, value: unknown) {
		try {
			localStorage.setItem(`quench:${key}`, JSON.stringify(value));
		} catch {}
	},
};
