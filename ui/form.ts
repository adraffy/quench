// Constructor form generated from the ABI, one typed field per parameter.

import type { AbiParameter, Address } from "viem";
import { formatEther, keccak256, pad, stringToHex, toBytes } from "viem";
import { namehash } from "viem/ens";
import { coerceValue, intRange, parseInteger, ValueError } from "../src/values.ts";
import type { Candidates } from "./api.ts";
import { h, replace, shortAddr } from "./dom.ts";

export type FormCtx = {
	candidates(internalType: string): Promise<Candidates>;
	me(): Address | undefined;
	changed(): void;
	/** Register a callback for when the wallet or the deployment list changes. */
	onRefresh(fn: () => void): void;
};

export interface Field {
	el: HTMLElement;
	path: string;
	get(): unknown;
	set(v: unknown): void;
	/** Validation errors, each prefixed with its path. */
	errors(): string[];
	/** Show a server-side error on the field at `path`. Returns true if found. */
	showError(path: string, msg: string): boolean;
	clearErrors(): void;
	/** Mark as touched so errors show (e.g. on submit). */
	touch(): void;
}

type Param = AbiParameter & { components?: readonly AbiParameter[]; internalType?: string };

const arraySuffix = (type: string) => {
	const m = type.match(/^(.*)\[(\d*)\]$/);
	return m ? { inner: m[1]!, length: m[2] ? Number(m[2]) : undefined } : undefined;
};

/** Strip one array level from internalType too ("contract IA[]" → "contract IA"). */
const innerInternal = (t?: string) => t?.replace(/\[\d*\]$/, "");

function typeLabel(p: Param) {
	const it = p.internalType;
	if (!it || it === p.type) return p.type;
	if (it.startsWith("struct ")) return `${it.slice(7)} (tuple)`;
	if (it.startsWith("enum ")) return `${it.slice(5)} (enum, ${p.type})`;
	if (it.startsWith("contract ")) return `${it.slice(9)} (address)`;
	return it;
}

export function buildField(param: Param, path: string, ctx: FormCtx): Field {
	const arr = arraySuffix(param.type);
	if (arr) return arrayField(param, arr, path, ctx);
	if (param.type === "tuple") return tupleField(param, path, ctx);
	return leafField(param, path, ctx);
}

export function buildForm(inputs: readonly AbiParameter[], ctx: FormCtx) {
	const fields = inputs.map((p, i) => buildField(p as Param, p.name || `arg${i}`, ctx));
	return {
		el: h("div", { class: "form" }, fields.map((f) => f.el)),
		fields,
		get: () => fields.map((f) => f.get()),
		set: (values: unknown[]) => fields.forEach((f, i) => values[i] !== undefined && f.set(values[i])),
		errors: () => fields.flatMap((f) => f.errors()),
		showError: (path: string, msg: string) => fields.some((f) => f.showError(path, msg)),
		clearErrors: () => fields.forEach((f) => f.clearErrors()),
		touch: () => fields.forEach((f) => f.touch()),
	};
}

function header(param: Param, path: string, extra?: HTMLElement) {
	const name = param.name || path.split(/[.[]/).at(-1) || path;
	return h("div", { class: "field-head" }, h("span", { class: "field-name" }, name), h("span", { class: "field-type" }, typeLabel(param)), extra);
}

function leafField(param: Param, path: string, ctx: FormCtx): Field {
	const { type } = param;
	let touched = false;
	let serverError: string | undefined;
	const errEl = h("div", { class: "field-error" });
	const hintEl = h("div", { class: "field-hint" });
	const extras = h("div", { class: "field-extras" });

	const isBool = type === "bool";
	const isBytes = /^bytes\d*$/.test(type);
	const range = intRange(type);
	const mono = type === "address" || isBytes || !!range;

	const input = isBool
		? h("input", { type: "checkbox", class: "check" })
		: type === "bytes"
			? h("textarea", { class: "input mono", rows: 2, spellcheck: "false" })
			: h("input", {
					type: "text",
					class: `input${mono ? " mono" : ""}`,
					spellcheck: "false",
					autocomplete: "off",
					placeholder: param.internalType?.startsWith("enum ") ? "0, 1, …" : placeholderFor(type, range),
				});

	const raw = (): unknown => {
		if (input instanceof HTMLInputElement && input.type === "checkbox") return input.checked;
		const v = (input as HTMLInputElement | HTMLTextAreaElement).value;
		if (isBytes && type === "bytes" && v.trim() === "") return "0x";
		return v.trim();
	};

	const validate = (): string | undefined => {
		const v = raw();
		if (range && v === "") return "required";
		if (type === "address" && v === "") return "required";
		if (isBytes && type !== "bytes" && v === "") return "required";
		try {
			coerceValue(param, v, path);
		} catch (err) {
			if (err instanceof ValueError) return err.message.slice(err.path.length ? err.path.length + 2 : 0);
			return (err as Error).message;
		}
	};

	const render = () => {
		const err = serverError ?? (touched ? validate() : undefined);
		errEl.textContent = err ?? "";
		field.el.classList.toggle("invalid", !!err);
		if (range) {
			const v = raw() as string;
			let hint = "";
			if (v) {
				try {
					const n = parseInteger(v);
					hint = `= ${n.toLocaleString("en-US")}`;
					if (n >= 10n ** 12n) hint += `  (${formatEther(n)} × 10¹⁸)`;
				} catch {}
			}
			hintEl.textContent = hint;
		}
	};

	const onInput = () => {
		serverError = undefined;
		render();
		ctx.changed();
	};
	input.addEventListener(isBool ? "change" : "input", () => {
		if (isBool) touched = true;
		onInput();
	});
	input.addEventListener("blur", () => {
		touched = true;
		render();
	});

	const setValue = (v: string) => {
		(input as HTMLInputElement).value = v;
		touched = true;
		onInput();
	};

	if (type === "address") addressExtras(param, ctx, extras, setValue);
	if (type === "bytes32") bytes32Extras(extras, setValue);
	if (param.internalType?.startsWith("enum ")) hintEl.textContent = "enum: enter the member's index (0, 1, …)";

	const field: Field = {
		el: h("div", { class: `field leaf${isBool ? " bool" : ""}` }, header(param, path), h("div", { class: "field-body" }, input, extras), hintEl, errEl),
		path,
		get: raw,
		set(v) {
			if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = v === true || v === "true";
			else (input as HTMLInputElement).value = v === undefined || v === null ? "" : String(v);
			render();
		},
		errors() {
			const e = validate();
			return e ? [`${path}: ${e}`] : [];
		},
		showError(p, msg) {
			if (p !== path) return false;
			serverError = msg.startsWith(`${path}: `) ? msg.slice(path.length + 2) : msg;
			render();
			return true;
		},
		clearErrors() {
			serverError = undefined;
			render();
		},
		touch() {
			touched = true;
			render();
		},
	};
	return field;
}

function placeholderFor(type: string, range?: [bigint, bigint]) {
	if (type === "address") return "0x… address";
	if (range) return type.startsWith("u") ? "123, 1e18, 1.5 ether, 0x…" : "-5, 1e18, 0x…";
	const m = type.match(/^bytes(\d+)$/);
	if (m) return `0x… (${m[1]} bytes)`;
	if (type === "bytes") return "0x…";
	return "";
}

function addressExtras(param: Param, ctx: FormCtx, el: HTMLElement, setValue: (v: string) => void) {
	const internal = param.internalType ?? "address";
	const chips = h("div", { class: "chips" });
	el.append(chips);
	const render = (c?: Candidates) => {
		const items: HTMLElement[] = [];
		const me = ctx.me();
		if (me) items.push(h("button", { type: "button", class: "chip", title: me, onClick: () => setValue(me) }, "my address"));
		const list = c?.deployments ?? [];
		for (const d of [...list].reverse().slice(0, 8)) {
			items.push(
				h("button", { type: "button", class: `chip${c?.matched ? " match" : ""}`, title: `${d.artifact}\n${d.address}`, onClick: () => setValue(d.address) },
					h("b", null, d.label), ` v${d.version} `, h("span", { class: "mono dim" }, shortAddr(d.address))),
			);
		}
		if (c?.matched && c.interface) {
			items.unshift(h("span", { class: "chips-note" }, list.length ? `implements ${c.interface}:` : `no deployments implement ${c.interface}`));
		} else if (list.length) {
			items.unshift(h("span", { class: "chips-note" }, "deployments:"));
		}
		replace(chips, items);
	};
	const load = () => ctx.candidates(internal).then(render, () => render());
	render();
	void load();
	ctx.onRefresh(load); // wallet or deployments changed
}

function bytes32Extras(el: HTMLElement, setValue: (v: string) => void) {
	const text = h("input", { type: "text", class: "input small", placeholder: "text" });
	const row = h("div", { class: "helper-row", hidden: true },
		text,
		h("button", { type: "button", class: "btn small", onClick: () => setValue(keccak256(toBytes(text.value))) }, "keccak256"),
		h("button", { type: "button", class: "btn small", onClick: () => setValue(namehash(text.value)) }, "namehash"),
		h("button", { type: "button", class: "btn small", onClick: () => {
			const b = toBytes(text.value);
			if (b.length <= 32) setValue(pad(stringToHex(text.value), { dir: "right", size: 32 }));
		} }, "utf-8"),
	);
	el.append(h("button", { type: "button", class: "link small", onClick: () => (row.hidden = !row.hidden) }, "from text…"), row);
}

function tupleField(param: Param, path: string, ctx: FormCtx): Field {
	const comps = (param.components ?? []) as Param[];
	const keyOf = (c: Param, i: number) => c.name || String(i);
	const children = comps.map((c, i) => buildField(c, `${path}.${keyOf(c, i)}`, ctx));
	const named = comps.every((c) => c.name);
	return {
		el: h("fieldset", { class: "field tuple" }, h("legend", null, header(param, path)), children.map((f) => f.el)),
		path,
		get: () => (named ? Object.fromEntries(comps.map((c, i) => [c.name, children[i]!.get()])) : children.map((f) => f.get())),
		set(v) {
			if (Array.isArray(v)) children.forEach((f, i) => f.set(v[i]));
			else if (v && typeof v === "object") comps.forEach((c, i) => children[i]!.set((v as Record<string, unknown>)[keyOf(c, i)]));
		},
		errors: () => children.flatMap((f) => f.errors()),
		showError: (p, msg) => children.some((f) => f.showError(p, msg)),
		clearErrors: () => children.forEach((f) => f.clearErrors()),
		touch: () => children.forEach((f) => f.touch()),
	};
}

function arrayField(param: Param, arr: { inner: string; length?: number }, path: string, ctx: FormCtx): Field {
	const inner = { ...param, type: arr.inner, internalType: innerInternal(param.internalType), name: "" } as Param;
	const fixed = arr.length !== undefined;
	let children: Field[] = [];
	const list = h("div", { class: "array-items" });
	const count = h("span", { class: "dim" });

	const rebuild = (values: unknown[]) => {
		children = values.map((_, i) => buildField(inner, `${path}[${i}]`, ctx));
		children.forEach((f, i) => values[i] !== undefined && f.set(values[i]));
		replace(
			list,
			children.map((f, i) =>
				h("div", { class: "array-item" },
					h("span", { class: "array-index" }, String(i)),
					f.el,
					!fixed && h("button", { type: "button", class: "icon-btn", title: "remove", onClick: () => {
						const vals = children.map((c) => c.get());
						vals.splice(i, 1);
						rebuild(vals);
						ctx.changed();
					} }, "×"),
				),
			),
		);
		count.textContent = fixed ? `${arr.length} items` : `${children.length} item${children.length === 1 ? "" : "s"}`;
	};
	rebuild(Array.from({ length: arr.length ?? 0 }, () => undefined));

	const add = !fixed && h("button", { type: "button", class: "btn small", onClick: () => {
		rebuild([...children.map((c) => c.get()), undefined]);
		ctx.changed();
	} }, "+ add");

	return {
		el: h("div", { class: "field array" }, header(param, path, h("span", { class: "array-tools" }, count, add)), list),
		path,
		get: () => children.map((f) => f.get()),
		set(v) {
			if (!Array.isArray(v)) return;
			if (fixed) children.forEach((f, i) => f.set(v[i]));
			else rebuild(v);
		},
		errors: () => children.flatMap((f) => f.errors()),
		showError: (p, msg) => children.some((f) => f.showError(p, msg)),
		clearErrors: () => children.forEach((f) => f.clearErrors()),
		touch: () => children.forEach((f) => f.touch()),
	};
}
