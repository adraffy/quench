// Constructor form generated from the ABI: one typed, controlled field per parameter.

import { Loader2, Plus, Trash2, Type, Wallet, X } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import type { AbiParameter, Address } from "viem";
import { formatEther, keccak256, numberToHex, pad, stringToHex, toBytes } from "viem";
import { namehash } from "viem/ens";
import { coerceValue, intRange, looksLikeName, memberOf, parseInteger, ValueError } from "../../src/values.ts";
import type { Candidates, EnsResult } from "../api.ts";
import { api } from "../api.ts";
import { shortAddr } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Hex, Natspec, Ver } from "./common.tsx";
import { SectionDivider } from "./Section.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { Input } from "./ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

export type Param = AbiParameter & { components?: readonly Param[]; internalType?: string; /** an enum's member names (withEnums) */ members?: readonly string[] };

export type FormCtx = {
	candidates(internalType: string): Promise<Candidates>;
	me?: Address;
	/** server-side errors by param path */
	serverErrors: Map<string, string>;
	/** show errors on untouched fields too */
	showAll: boolean;
	/** bumps when deployments change, to reload suggestions */
	refreshKey: number;
};

const arraySuffix = (type: string) => {
	const m = type.match(/^(.*)\[(\d*)\]$/);
	return m ? { inner: m[1]!, length: m[2] ? Number(m[2]) : undefined } : undefined;
};
const innerParam = (p: Param, inner: string) => ({ ...p, type: inner, internalType: p.internalType?.replace(/\[\d*\]$/, ""), name: "" }) as Param;
const keyOf = (c: Param, i: number) => c.name || String(i);

export function defaultValue(p: Param): unknown {
	const arr = arraySuffix(p.type);
	if (arr) return arr.length !== undefined ? Array.from({ length: arr.length }, () => defaultValue(innerParam(p, arr.inner))) : [];
	if (p.type === "tuple") return Object.fromEntries((p.components ?? []).map((c, i) => [keyOf(c, i), defaultValue(c)]));
	if (p.type === "bool") return false;
	return "";
}

export function defaultValues(params: readonly Param[]) {
	return params.map(defaultValue);
}

/** Validation for one leaf value; undefined if fine. */
function leafError(p: Param, raw: unknown, path: string): string | undefined {
	const { type } = p;
	const v = typeof raw === "string" ? raw.trim() : raw;
	if (v === "" && (intRange(type) || type === "address" || /^bytes\d+$/.test(type))) return "required";
	if (type === "address" && looksLikeName(v)) return; // the server resolves it; the field shows the lookup
	try {
		coerceValue(p, type === "bytes" && v === "" ? "0x" : v, path);
	} catch (err) {
		if (err instanceof ValueError) return err.message.slice(err.path ? err.path.length + 2 : 0);
		return (err as Error).message;
	}
}

export function collectErrors(params: readonly Param[], values: unknown[]): { path: string; message: string }[] {
	const out: { path: string; message: string }[] = [];
	const walk = (p: Param, v: unknown, path: string) => {
		const arr = arraySuffix(p.type);
		if (arr) return (Array.isArray(v) ? v : []).forEach((x, i) => walk(innerParam(p, arr.inner), x, `${path}[${i}]`));
		if (p.type === "tuple") {
			return (p.components ?? []).forEach((c, i) => walk(c, (v as Record<string, unknown>)?.[keyOf(c, i)], `${path}.${keyOf(c, i)}`));
		}
		const e = leafError(p, v, path);
		if (e) out.push({ path, message: e });
	};
	params.forEach((p, i) => walk(p, values[i], p.name || `arg${i}`));
	return out;
}

/** Values in the shape the server accepts (trimmed strings, "0x" for empty bytes). */
export function cleanValues(params: readonly Param[], values: unknown[]): unknown[] {
	const clean = (p: Param, v: unknown): unknown => {
		const arr = arraySuffix(p.type);
		if (arr) return (Array.isArray(v) ? v : []).map((x) => clean(innerParam(p, arr.inner), x));
		if (p.type === "tuple") {
			return Object.fromEntries((p.components ?? []).map((c, i) => [keyOf(c, i), clean(c, (v as Record<string, unknown>)?.[keyOf(c, i)])]));
		}
		if (typeof v === "string") return p.type === "bytes" && v.trim() === "" ? "0x" : v.trim();
		return v;
	};
	return params.map((p, i) => clean(p, values[i]));
}

function typeLabel(p: Param) {
	const it = p.internalType;
	if (!it || it === p.type) return p.type;
	if (it.startsWith("struct ")) return `${it.slice(7)} · tuple`;
	if (it.startsWith("enum ")) return `${it.slice(5)} · enum ${p.type}`;
	if (it.startsWith("contract ")) return `${it.slice(9)} · address`;
	return it;
}

export function AbiForm({ params, values, onChange, ctx, docs }: {
	params: readonly Param[];
	values: unknown[];
	onChange(values: unknown[]): void;
	ctx: FormCtx;
	/** NatSpec @param text by parameter name, shown under each field's name */
	docs?: Record<string, string>;
}) {
	return (
		<div className="grid gap-4">
			{params.map((p, i) => (
				<Fragment key={i}>
					{i > 0 && <SectionDivider />}
					<ParamField
						param={p}
						path={p.name || `arg${i}`}
						value={values[i]}
						onChange={(v) => onChange(values.map((x, j) => (j === i ? v : x)))}
						ctx={ctx}
						doc={p.name ? docs?.[p.name] : undefined}
					/>
				</Fragment>
			))}
		</div>
	);
}

type FieldProps = { param: Param; path: string; value: unknown; onChange(v: unknown): void; ctx: FormCtx; hideHead?: boolean; doc?: string };

function ParamField(props: FieldProps) {
	const arr = arraySuffix(props.param.type);
	if (arr) return <ArrayField {...props} inner={arr.inner} length={arr.length} />;
	if (props.param.type === "tuple") return <TupleField {...props} />;
	return <LeafField {...props} />;
}

function FieldHead({ param, path, doc, children }: { param: Param; path: string; doc?: string; children?: React.ReactNode }) {
	const name = param.name || path.split(/[.[]/).at(-1) || path;
	return (
		<div className="grid gap-0.5">
			<div className="flex items-baseline gap-2">
				<span className="font-medium">{name}</span>
				<span className="font-mono text-xs text-muted-foreground">{typeLabel(param)}</span>
				{children && <div className="ml-auto flex items-center gap-2">{children}</div>}
			</div>
			{doc && <Natspec text={doc} className="text-xs" />}
		</div>
	);
}

function LeafField({ param, path, value, onChange, ctx, hideHead, doc }: FieldProps) {
	const [touched, setTouched] = useState(false);
	const { type } = param;
	const range = intRange(type);
	const isBytes = /^bytes\d*$/.test(type);
	const mono = type === "address" || isBytes || !!range;
	const serverError = ctx.serverErrors.get(path);
	const ens = useEnsLookup(type === "address" ? value : undefined);
	const ensError = ens?.result && !ens.result.address ? (ens.result.error ? `${ens.name}: ${ens.result.error}` : `${ens.result.name} has no address${ens.result.via ? ` (looked up on ${ens.result.via})` : ""}`) : undefined;
	const error = serverError ?? ensError ?? (touched || ctx.showAll ? leafError(param, value, path) : undefined);
	const set = (v: unknown) => {
		setTouched(true);
		onChange(v);
	};

	let hint: string | undefined;
	if (range && typeof value === "string" && value.trim()) {
		try {
			const n = parseInteger(value);
			hint = `= ${n.toLocaleString("en-US")}${n >= 10n ** 12n ? `  (${formatEther(n)} × 10¹⁸)` : ""}`;
		} catch {}
	}
	const { members } = param;
	const isEnum = param.internalType?.startsWith("enum ");

	const placeholder =
		type === "address" ? "0x… address or ENS name"
		: isEnum ? "0, 1, …"
		: range ? (type.startsWith("u") ? "123, 1e18, 1.5 ether, 0x…" : "-5, 1e18, 0x…")
		: /^bytes(\d+)$/.test(type) ? `0x… (${type.slice(5)} bytes)`
		: type === "bytes" ? "0x…"
		: "";

	const control =
		type === "bool" ? (
			<label className="flex items-center gap-2 text-sm">
				<Checkbox aria-label={path} checked={value === true} onCheckedChange={(c) => set(c === true)} />
				{value === true ? "true" : "false"}
			</label>
		) : members ? (
			// the name, not its number: if a rebuild moves the member, the choice still means the same
			<Select value={memberOf(value, members) ?? String(value ?? "")} onValueChange={set}>
				<SelectTrigger aria-label={path} aria-invalid={!!error} className="w-full font-mono text-xs"><SelectValue placeholder="Choose…" /></SelectTrigger>
				<SelectContent position="popper">
					{members.map((m, i) => (
						<SelectItem key={m} value={m} className="font-mono text-xs">{m} <span className="text-muted-foreground">({i})</span></SelectItem>
					))}
				</SelectContent>
			</Select>
		) : type === "bytes" ? (
			<textarea
				className={cn("min-h-16 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", error && "border-destructive")}
				aria-label={path}
				spellCheck={false}
				placeholder={placeholder}
				value={String(value ?? "")}
				onChange={(e) => set(e.target.value)}
				onBlur={() => setTouched(true)}
				aria-invalid={!!error}
			/>
		) : (
			<Input
				aria-label={path}
				className={cn(mono && "font-mono text-xs", error && "border-destructive")}
				spellCheck={false}
				autoComplete="off"
				placeholder={placeholder}
				value={String(value ?? "")}
				onChange={(e) => set(e.target.value)}
				onBlur={() => setTouched(true)}
				aria-invalid={!!error}
			/>
		);

	return (
		<div className="grid min-w-0 gap-1.5">
			{!hideHead && <FieldHead param={param} path={path} doc={doc} />}
			{control}
			{ens && !error && <EnsHint lookup={ens} />}
			{type === "address" && <AddressSuggestions param={param} ctx={ctx} onPick={set} />}
			{type === "bytes32" && <Bytes32Helper onPick={set} />}
			{hint && <div className="font-mono text-xs text-muted-foreground">{hint}</div>}
			{isEnum && !members && !hint && <div className="text-xs text-muted-foreground">enum: enter the member's number (its source is missing or changed since the build, so its names aren't known)</div>}
			{error && <div className="text-xs text-destructive">{error}</div>}
		</div>
	);
}

const ensCache = new Map<string, Promise<EnsResult>>();

/** The server's answer for a name, shared by every field and kept for a minute (the server caches too). */
function lookupName(name: string): Promise<EnsResult> {
	let p = ensCache.get(name);
	if (!p) {
		p = api<EnsResult>(`/api/ens?name=${encodeURIComponent(name)}`).catch((err: Error) => ({ name, address: null, via: "", error: err.message }));
		ensCache.set(name, p);
		setTimeout(() => ensCache.delete(name), 60_000);
	}
	return p;
}

type EnsLookup = { name: string; result?: EnsResult };

/** For a value that looks like an ENS name: its lookup, after a short pause in typing. */
function useEnsLookup(value: unknown): EnsLookup | undefined {
	const name = looksLikeName(value) ? (value as string).trim() : undefined;
	const [done, setDone] = useState<EnsLookup>();
	useEffect(() => {
		if (!name) return;
		let live = true;
		const t = setTimeout(() => void lookupName(name).then((result) => live && setDone({ name, result })), 300);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [name]);
	if (!name) return undefined;
	return done?.name === name ? done : { name };
}

function EnsHint({ lookup }: { lookup: EnsLookup }) {
	const { result } = lookup;
	if (!result) {
		return (
			<div className="flex items-center gap-1.5 text-xs text-muted-foreground">
				<Loader2 className="size-3 animate-spin" /> looking up {lookup.name}…
			</div>
		);
	}
	if (!result.address) return null;
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
			<span className="font-mono">=</span>
			<Hex value={result.address} short className="text-foreground sm:hidden" />
			<Hex value={result.address} className="hidden text-foreground sm:inline-flex" />
			{result.name !== lookup.name && <span>· as {result.name}</span>}
			<span>· ENS on {result.via}</span>
		</div>
	);
}

function AddressSuggestions({ param, ctx, onPick }: { param: Param; ctx: FormCtx; onPick(v: string): void }) {
	const internal = param.internalType ?? "address";
	const [c, setC] = useState<Candidates>();
	useEffect(() => {
		let live = true;
		ctx.candidates(internal).then((x) => live && setC(x), () => {});
		return () => {
			live = false;
		};
	}, [internal, ctx.refreshKey]);
	const list = [...(c?.deployments ?? [])].reverse().slice(0, 8);
	if (!ctx.me && !list.length && !(c?.matched && c.interface)) return null;
	return (
		<div className="flex flex-wrap items-center gap-1.5">
			{c?.matched && c.interface ? (
				<span className="text-xs text-muted-foreground">{list.length ? `implements ${c.interface}:` : `nothing deployed implements ${c.interface}`}</span>
			) : list.length ? (
				<span className="text-xs text-muted-foreground">deployments:</span>
			) : null}
			{list.map((d) => (
				<Badge
					key={`${d.label}@${d.version}`}
					asChild
					variant={c?.matched ? "default" : "secondary"}
					className={cn("cursor-pointer", c?.matched && "bg-primary/15 text-foreground hover:bg-primary/25")}
				>
					<button type="button" title={`${d.artifact}\n${d.address}`} onClick={() => onPick(d.address)}>
						{d.label} <Ver n={d.version} /> <span className="font-mono opacity-60">{shortAddr(d.address)}</span>
					</button>
				</Badge>
			))}
			{ctx.me && (
				<Badge asChild variant="outline" className="cursor-pointer">
					<button type="button" title={ctx.me} onClick={() => onPick(ctx.me!)}>
						<Wallet /> my address
					</button>
				</Badge>
			)}
		</div>
	);
}

/** A number as a 32-byte word, as uint256 encodes it (123 → 0x…007b); undefined unless it's a whole number that fits. */
function wordOf(text: string): string | undefined {
	if (!text.trim()) return undefined;
	try {
		const n = parseInteger(text);
		return n >= 0n && n < 1n << 256n ? pad(numberToHex(n), { size: 32 }) : undefined;
	} catch {
		return undefined;
	}
}

function Bytes32Helper({ onPick }: { onPick(v: string): void }) {
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("");
	if (!open) {
		return (
			<Button type="button" variant="link" size="xs" className="h-auto justify-self-start p-0 text-xs" onClick={() => setOpen(true)}>
				<Type /> Compute from…
			</Button>
		);
	}
	const number = wordOf(text);
	return (
		<div className="flex flex-wrap items-center gap-1.5">
			<Input className="h-7 w-48 text-xs" placeholder="text or a number" value={text} onChange={(e) => setText(e.target.value)} />
			<Button type="button" size="xs" variant="secondary" onClick={() => onPick(keccak256(toBytes(text)))}>keccak256</Button>
			<Button type="button" size="xs" variant="secondary" onClick={() => onPick(namehash(text))}>namehash</Button>
			<Button type="button" size="xs" variant="secondary" disabled={toBytes(text).length > 32} onClick={() => onPick(pad(stringToHex(text), { dir: "right", size: 32 }))}>utf-8</Button>
			<Button type="button" size="xs" variant="secondary" disabled={!number} title={number ?? "a whole number from 0 to 2²⁵⁶−1"} onClick={() => number && onPick(number)}>decimal</Button>
			<Button type="button" size="icon-xs" variant="ghost" onClick={() => setOpen(false)}><X /></Button>
		</div>
	);
}

function TupleField({ param, path, value, onChange, ctx, hideHead, doc }: FieldProps) {
	const comps = (param.components ?? []) as Param[];
	const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
	return (
		<fieldset className="grid min-w-0 gap-4 rounded-lg border p-3">
			{!hideHead && <legend className="px-1.5"><FieldHead param={param} path={path} doc={doc} /></legend>}
			{comps.map((c, i) => (
				<ParamField
					key={i}
					param={c}
					path={`${path}.${keyOf(c, i)}`}
					value={obj[keyOf(c, i)]}
					onChange={(v) => onChange({ ...obj, [keyOf(c, i)]: v })}
					ctx={ctx}
				/>
			))}
		</fieldset>
	);
}

function ArrayField({ param, path, value, onChange, ctx, inner, length, doc }: FieldProps & { inner: string; length?: number }) {
	const items = Array.isArray(value) ? value : [];
	const innerP = innerParam(param, inner);
	const fixed = length !== undefined;
	return (
		<div className="grid min-w-0 gap-2">
			<FieldHead param={param} path={path} doc={doc}>
				<span className="text-xs text-muted-foreground">{items.length} item{items.length === 1 ? "" : "s"}</span>
				{!fixed && (
					<Button type="button" size="xs" variant="outline" onClick={() => onChange([...items, defaultValue(innerP)])}>
						<Plus /> add
					</Button>
				)}
			</FieldHead>
			{items.length > 0 && (
				<div className="grid gap-3 border-l-2 pl-3">
					{items.map((v, i) => (
						<div key={i} className="grid grid-cols-[1.5rem_1fr_auto] items-start gap-2">
							<span className="pt-2 font-mono text-xs text-muted-foreground">{i}</span>
							<ParamField param={innerP} path={`${path}[${i}]`} value={v} onChange={(x) => onChange(items.map((y, j) => (j === i ? x : y)))} ctx={ctx} hideHead />
							{!fixed ? (
								<Button type="button" size="icon-sm" variant="ghost" className="text-destructive hover:bg-destructive/10 hover:text-destructive" title="remove" onClick={() => onChange(items.filter((_, j) => j !== i))}>
									<Trash2 />
								</Button>
							) : <span />}
						</div>
					))}
				</div>
			)}
		</div>
	);
}
