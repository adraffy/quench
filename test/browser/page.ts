// quench's page in a real browser, for tests: Bun.WebView (the system's WebKit on macOS, Chrome
// elsewhere), with native clicks and typing. Things are found the way a user finds them, by the
// text or label they see, and every action waits for its target.

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAC = process.platform === "darwin";
/** Chrome or Chromium, where there's no system WebKit to use */
const CHROME = process.env.BUN_CHROME_PATH ?? ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"].map((n) => Bun.which(n)).find(Boolean);

/** Without a browser the tests are skipped, except in CI, where that would hide them. */
export const skipBrowser = !MAC && !CHROME && !process.env.CI;

const WAIT = 10_000;
/** where a failed wait leaves a screenshot (CI uploads the folder) */
const SHOTS = process.env.QUENCH_TEST_SHOTS ?? join(tmpdir(), "quench-test-shots");

/** Where to look: a section by its title ("Preview"), or a CSS selector. Default: the whole page. */
type Within = { in?: string };

/** Runs in the page: what a user would call the elements they see. */
function pageFinder() {
	const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
	const visible = (el: Element) => {
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
	};
	const matches = (text: string, want: { text?: string; source?: string; flags?: string }) => (want.source !== undefined ? new RegExp(want.source, want.flags).test(text) : text === want.text);
	const root = (within?: string): ParentNode | null => {
		if (!within) return document;
		if (/^[A-Z]/.test(within)) return [...document.querySelectorAll("fieldset")].find((f) => norm(f.querySelector("legend")?.textContent) === within) ?? null;
		return document.querySelector(within);
	};
	const disabled = (el: Element) => el.matches(":disabled, [aria-disabled=true], [data-disabled]") || !!(el as HTMLLabelElement).control?.matches(":disabled");
	return {
		/** What can be clicked, by its text (a label counts: clicking it is clicking its control). */
		clickable(want: { text?: string }, within?: string) {
			const all = [...(root(within)?.querySelectorAll("button, a, label, [role=option], [role=menuitem]") ?? [])];
			return all.filter((el) => visible(el) && matches(norm((el as HTMLElement).innerText) || norm(el.getAttribute("aria-label")), want));
		},
		/** A form field, by its label. */
		field(want: { text?: string }, within?: string) {
			const all = [...(root(within)?.querySelectorAll("input, textarea, [role=checkbox]") ?? [])];
			return all.filter((el) => visible(el) && (matches(norm(el.getAttribute("aria-label")), want) || [...((el as HTMLInputElement).labels ?? [])].some((l) => matches(norm(l.innerText), want))));
		},
		disabled,
		text(within?: string) {
			const r = root(within);
			return r ? norm(((r === document ? document.body : r) as HTMLElement).innerText) : null;
		},
		/** Marks the element so a native click can find it, and brings it on screen, clear of the header. */
		mark(el: Element) {
			for (const x of document.querySelectorAll("[data-test-target]")) x.removeAttribute("data-test-target");
			el.setAttribute("data-test-target", "");
			el.scrollIntoView({ block: "center", behavior: "instant" });
		},
		/** Is the marked element where it will stay? A menu slides and zooms as it opens. */
		still() {
			const el = document.querySelector("[data-test-target]");
			return !document.getAnimations().some((a) => a.playState !== "finished" && (a.effect as KeyframeEffect | null)?.target?.contains(el));
		},
		/**
		 * The page can move between aiming and clicking (a list refreshed, a menu opening). A click that
		 * lands beside the marked element is kept from the page, and noted, so it can be aimed again.
		 */
		guardClicks() {
			let missed = false;
			const guard = (e: Event) => {
				const target = document.querySelector("[data-test-target]");
				const beside = !!target && !target.contains(e.target as Element);
				if (e.type === "pointerdown") missed = beside;
				// a menu's option is chosen on release
				if (e.type === "pointerup" && target?.matches("[role=option]")) missed ||= beside;
				if (!missed) return;
				e.preventDefault();
				e.stopImmediatePropagation();
				(window as { __missed?: string }).__missed = `it hit "${norm((e.target as HTMLElement).innerText).slice(0, 60)}"`;
			};
			for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) addEventListener(type, guard, true);
		},
	};
}

type Want = string | RegExp;
const wire = (w: Want) => (typeof w === "string" ? { text: w } : { source: w.source, flags: w.flags });

export class Page {
	private errors: string[] = [];
	private constructor(private view: Bun.WebView) {}

	/** Opens quench's page (the URL with its token) and waits for it to render. */
	static async open(url: string, { width = 1400, height = 1000 } = {}): Promise<Page> {
		let page!: Page;
		const view = new Bun.WebView({
			width,
			height,
			// url: false: never attach to a Chrome the developer has open
			backend: MAC ? "webkit" : { type: "chrome", url: false, ...(CHROME ? { path: CHROME } : {}) },
			console: (type: string, ...args: unknown[]) => void (type === "error" && page.errors.push(args.map((a) => (a as { description?: string })?.description ?? String(a)).join(" "))),
		});
		page = new Page(view);
		await page.load(() => view.navigate(url));
		return page;
	}

	private async load(go: () => Promise<void>) {
		await go();
		await this.view.evaluate(`(() => {
			window.__find = (${pageFinder})();
			__find.guardClicks();
			addEventListener("error", (e) => console.error("uncaught: " + e.message));
			// requests the page has open when it's reloaded fail; no one is there to see it
			addEventListener("unhandledrejection", (e) => window.__leaving || console.error("unhandled: " + (e.reason?.message ?? e.reason)));
		})()`);
		await this.until("the page to render", () => this.evaluate<boolean>(`!!document.querySelector("header") && !!document.querySelector("main")`));
	}

	/** Loads the page again, as a user would mid-way. */
	async reload() {
		await this.evaluate("void (window.__leaving = true)");
		await this.load(async () => {
			await this.view.reload();
			// reload() can resolve while the old page is still there
			await this.until("the page to reload", () => this.evaluate<boolean>("!window.__leaving && document.readyState === 'complete'"));
		});
	}

	evaluate<T>(js: string): Promise<T> {
		return this.view.evaluate<T>(js);
	}

	/** Waits for `check` to give something truthy; a timeout says what the page showed instead. */
	async until<T>(what: string, check: () => Promise<T>, timeout = WAIT): Promise<NonNullable<T>> {
		const end = Date.now() + timeout;
		let last: unknown;
		do {
			try {
				const v = await check();
				if (v) return v as NonNullable<T>;
				last = undefined;
			} catch (err) {
				last = err;
			}
			await Bun.sleep(25);
		} while (Date.now() < end);
		mkdirSync(SHOTS, { recursive: true });
		const shot = join(SHOTS, `${what.replace(/[^\w]+/g, "-").slice(0, 60)}-${Date.now()}.png`);
		await Bun.write(shot, await this.view.screenshot());
		const text = await this.evaluate<string>("document.body.innerText").catch(() => "");
		throw new Error(`waited ${timeout / 1000}s for ${what}${last ? ` (${(last as Error).message})` : ""}\nscreenshot: ${shot}\n${this.errors.length ? `page errors: ${this.errors.join("\n")}\n` : ""}the page:\n${text}`);
	}

	/** The one enabled element that matches, marked for a native click. */
	private async target(kind: "clickable" | "field", want: Want, { in: within }: Within) {
		const args = `${JSON.stringify(wire(want))}, ${JSON.stringify(within) ?? "undefined"}`;
		await this.until(`${kind === "field" ? "the field" : "something to click:"} ${want}${within ? ` in ${within}` : ""}`, async () => {
			const n = await this.evaluate<number>(`(() => {
				const found = __find.${kind}(${args}).filter((el) => !__find.disabled(el));
				if (found.length === 1) __find.mark(found[0]);
				return found.length;
			})()`);
			if (n > 1) throw new Error(`${n} of them match`);
			return n === 1;
		});
	}

	private async press(kind: "clickable" | "field", want: Want, within: Within) {
		for (let left = 3; ; left--) {
			await this.target(kind, want, within);
			// click() waits for it to hold still for two frames, which one that's about to move does too
			await this.until(`${want} to stop moving`, () => this.evaluate<boolean>("__find.still()"));
			try {
				// a re-render between finding and clicking replaces the element: the click then times out, unsent
				await this.view.click("[data-test-target]", { timeout: 2000 });
				const missed = await this.evaluate<string | null>("(() => { const m = window.__missed; delete window.__missed; return m ?? null; })()");
				if (!missed) return;
				throw new Error(`the click on ${want} missed: ${missed}`);
			} catch (err) {
				if (!left) throw err;
			}
		}
	}

	/** Clicks a button, link, label or menu item by its text. */
	async click(want: Want, within: Within = {}) {
		await this.press("clickable", want, within);
		// WebKit sometimes sends a click's mouseup without its pointerup, which is what a menu's option
		// waits for: it's highlighted, but not chosen. Clicking again can go the same way, so send that.
		if (await this.optionStays()) {
			await this.evaluate(`void document.querySelector("[data-test-target]").dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse" }))`);
		}
	}

	/** Was the last click on a menu's option, and is the menu still open a moment later? (Choosing one closes it.) */
	private async optionStays() {
		const open = () => this.evaluate<boolean>(`!!document.querySelector("[role=listbox][data-state=open] [data-test-target][role=option]")`);
		for (let i = 0; i < 20; i++) {
			if (!(await open())) return false;
			await Bun.sleep(25);
		}
		return true;
	}

	/** Replaces a field's text, found by its label. */
	async fill(label: Want, value: string, within: Within = {}) {
		await this.press("field", label, within);
		await this.evaluate(`document.activeElement.select()`);
		if (value) await this.view.type(value);
		else await this.view.press("Backspace");
		await this.until(`${label} to hold "${value}"`, () => this.evaluate<boolean>(`document.activeElement.value === ${JSON.stringify(value)}`));
	}

	value(label: Want, within: Within = {}) {
		return this.evaluate<string | undefined>(`__find.field(${JSON.stringify(wire(label))}, ${JSON.stringify(within.in) ?? "undefined"})[0]?.value`);
	}

	/** Waits until the text is on the page (whitespace collapsed), and returns the match. */
	async see(want: Want, { in: within }: Within = {}): Promise<RegExpMatchArray> {
		return this.until(`${want}${within ? ` in ${within}` : ""}`, async () => {
			const text = await this.text(within);
			return text === null ? null : typeof want === "string" ? (text.includes(want) ? ([want] as RegExpMatchArray) : null) : text.match(want);
		});
	}

	/** Waits until the text is gone. */
	async gone(want: Want, { in: within }: Within = {}) {
		await this.until(`${want} to go away`, async () => {
			const text = (await this.text(within)) ?? "";
			return typeof want === "string" ? !text.includes(want) : !want.test(text);
		});
	}

	/** Can it be clicked now? */
	async enabled(want: Want, { in: within }: Within = {}) {
		return this.evaluate<boolean>(`__find.clickable(${JSON.stringify(wire(want))}, ${JSON.stringify(within) ?? "undefined"}).some((el) => !__find.disabled(el))`);
	}

	text(within?: string) {
		return this.evaluate<string | null>(`__find.text(${JSON.stringify(within) ?? "undefined"})`);
	}

	/** Closes the page; an error it logged or didn't catch fails the test. */
	close() {
		this.view.close();
		if (this.errors.length) throw new Error(`the page logged errors:\n${this.errors.join("\n")}`);
	}
}
