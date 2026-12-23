// A call's or constructor's arguments, by name, type and value: a plan's steps, and a deployment's details.

import { Fragment } from "react";
import type { Deployment, Param as ArgParam } from "../api.ts";
import { memberOf } from "../../src/values.ts";
import { useApp } from "../context.ts";
import { shortAddr } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { CopyButton, Ver } from "./common.tsx";

/** A value as text: JSON for lists and structs. */
export function fmtValue(v: unknown) {
	if (v === undefined || v === null) return "";
	return typeof v === "string" ? v : JSON.stringify(v);
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

/** "(a, b, c)": values in the value color, addresses shortened. */
function Args({ args }: { args: readonly unknown[] }) {
	return (
		<>
			<span className="text-muted-foreground">(</span>
			<span className="text-value">{args.map((a) => (isAddr(a) ? shortAddr(a) : fmtValue(a))).join(", ")}</span>
			<span className="text-muted-foreground">)</span>
		</>
	);
}

/** Long values keep their start and end: "0x1234…cdef". */
const middle = (s: string, max = 48) => (s.length > max ? `${s.slice(0, max - 16)}…${s.slice(-12)}` : s);

/** Deployments by address (lowercase): a plan's units, then the chain's records. */
export type Known = Map<string, { label: string; version?: number; /** the plan unit that deploys or names it */ unit?: string }>;

/** The chain's records by address. */
export const knownRecords = (records: readonly Deployment[]): Known => new Map(records.map((r) => [r.address.toLowerCase(), { label: r.label, version: r.version }]));

const knownName = (k: { label: string; version?: number }) => (k.version !== undefined ? `${k.label} v${k.version}` : k.label);

/** One value, short: addresses and long hex keep their ends (known deployments by name), long text is cut, lists show a few items. */
function shortValue(v: unknown, known?: Known): string {
	if (isAddr(v)) {
		const k = known?.get(v.toLowerCase());
		return k ? knownName(k) : shortAddr(v);
	}
	if (typeof v === "string") return /^0x[0-9a-fA-F]{20,}$/.test(v) ? `${v.slice(0, 10)}…${v.slice(-6)}` : v.length > 32 ? `${v.slice(0, 28)}…` : v;
	if (Array.isArray(v)) return `[${v.slice(0, 3).map((x) => shortValue(x, known)).join(", ")}${v.length > 3 ? `, …` : ""}]`;
	if (v && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${k}: ${shortValue(x, known)}`).join(", ")}}`;
	return fmtValue(v);
}

/** What the copy button copies: the value as written (text, address, number), or JSON for lists and structs. */
const copyText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** How many items of a list to show, one per line; the rest are in the copy and the tooltip. */
const LIST_SHOWN = 8;

/** The deployment an address is: a chip that goes to its unit in this plan, else to the explorer. */
export function KnownChip({ address, record, onPick }: { address: string; record: { label: string; version?: number; unit?: string }; onPick?(key: string): void }) {
	const { explorer } = useApp();
	const name = (
		<>
			{record.label}
			{record.version !== undefined && <Ver n={record.version} />}
		</>
	);
	const cls = "ml-1 inline-flex shrink-0 items-center gap-1 rounded-md border bg-card px-1.5 align-[1px] font-sans text-[11px] leading-[18px] text-foreground";
	if (record.unit && onPick) {
		return <button type="button" className={cn(cls, "hover:bg-muted")} title={`go to ${record.unit}`} onClick={() => onPick(record.unit!)}>{name}</button>;
	}
	const href = explorer("address", address);
	if (href) return <a href={href} target="_blank" rel="noreferrer" className={cn(cls, "hover:bg-muted")} title="open in the explorer">{name}</a>;
	return <span className={cls}>{name}</span>;
}

/** One value in full where it fits: an address whole (with its deployment's name), a struct as `field: value`, long hex shortened. */
function ArgValue({ value, param, known, onPick }: { value: unknown; param?: ArgParam; known?: Known; onPick?(key: string): void }) {
	if (isAddr(value)) {
		const record = known?.get(value.toLowerCase());
		return (
			<>
				<FullAddress value={value} />
				{record && <KnownChip address={value} record={record} onPick={onPick} />}
			</>
		);
	}
	const fields = param?.components;
	if (fields && value && typeof value === "object") {
		const at = (i: number, f: ArgParam) => (Array.isArray(value) ? value[i] : (value as Record<string, unknown>)[f.name || String(i)]);
		return (
			<span className="text-muted-foreground">
				{fields.map((f, i) => (
					<Fragment key={i}>
						{i > 0 && ", "}
						{f.name || i}: <ArgValue value={at(i, f)} param={f} known={known} onPick={onPick} />
					</Fragment>
				))}
			</span>
		);
	}
	if (Array.isArray(value) || (value && typeof value === "object")) return <span className="text-value">{shortValue(value, known)}</span>;
	const member = memberOf(value, param?.members);
	if (member !== undefined) return <span className="text-value">{member} <span className="text-muted-foreground">({String(value)})</span></span>;
	return <span className="text-value">{middle(fmtValue(value))}</span>;
}

/** An address in full, or shortened on a phone, where it would wrap a few characters a line (the copy button copies it whole). */
function FullAddress({ value, className }: { value: string; className?: string }) {
	return (
		<>
			<span className="whitespace-nowrap text-value sm:hidden" title={value}>{shortAddr(value)}</span>
			<span className={cn("hidden text-value sm:inline", className)}>{value}</span>
		</>
	);
}

/** A value with its copy button: an address is "0x… [copy] [Name v1]", anything else "value [copy]". */
function ArgCell({ value, param, known, onPick }: { value: unknown; param?: ArgParam; known?: Known; onPick?(key: string): void }) {
	if (isAddr(value)) {
		const record = known?.get(value.toLowerCase());
		return (
			<>
				<FullAddress value={value} className="min-w-0 break-all" />
				<CopyButton text={value} className="shrink-0" />
				{record && <KnownChip address={value} record={record} onPick={onPick} />}
			</>
		);
	}
	return (
		<>
			<span className="min-w-0 break-all" title={typeof value === "string" ? undefined : JSON.stringify(value, null, 1)}>
				<ArgValue value={value} param={param} known={known} onPick={onPick} />
			</span>
			<CopyButton text={copyText(value)} className="shrink-0" />
		</>
	);
}

/** A call's or constructor's arguments: name, type, value; a list gets a line per item. Full values on hover and copy. */
export function ArgsTable({ params, args, known, onPick }: { params?: ArgParam[]; args: readonly unknown[]; known?: Known; onPick?(key: string): void }) {
	if (!args.length) return null;
	if (!params || params.length !== args.length) return <span className="min-w-0 truncate font-mono"><Args args={args} /></span>;
	return (
		<div className="grid min-w-0 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 font-mono">
			{params.map((p, i) => {
				const v = args[i];
				const item = Array.isArray(v) && /\[\d*\]$/.test(p.type) ? { ...p, type: p.type.replace(/\[\d*\]$/, "") } : undefined;
				return (
					<Fragment key={i}>
						<span className="text-foreground/80">{p.name || `arg${i}`}</span>
						<span className="text-muted-foreground">{p.type}</span>
						<span className="flex min-w-0 flex-wrap items-center gap-1">
							{item ? (
								<span className="text-muted-foreground">{(v as unknown[]).length} item{(v as unknown[]).length === 1 ? "" : "s"}</span>
							) : (
								<ArgCell value={v} param={p} known={known} onPick={onPick} />
							)}
							{item && <CopyButton text={copyText(v)} className="shrink-0" />}
						</span>
						{item &&
							(v as unknown[]).slice(0, LIST_SHOWN).map((x, j) => (
								<Fragment key={j}>
									<span className="text-right text-muted-foreground">[{j}]</span>
									<span className="col-span-2 flex min-w-0 flex-wrap items-center gap-1">
										<ArgCell value={x} param={item} known={known} onPick={onPick} />
									</span>
								</Fragment>
							))}
						{item && (v as unknown[]).length > LIST_SHOWN && (
							<>
								<span />
								<span className="col-span-2 text-muted-foreground" title={JSON.stringify(v, null, 1)}>… {(v as unknown[]).length - LIST_SHOWN} more (copy the list for all of them)</span>
							</>
						)}
					</Fragment>
				);
			})}
		</div>
	);
}
