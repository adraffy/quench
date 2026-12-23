// Deploying behind an ERC-1967 proxy from the picker, or upgrading one. The implementation goes first
// (or an existing one with this build's code is reused), then the proxy, which calls the initializer,
// or the upgrade, which points the recorded proxy at it: two steps, each with its own preview, since
// the second can't be simulated before the implementation exists.

import { Layers } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AbiFunction, Address } from "viem";
import { toFunctionSignature } from "viem";
import type { ContractInfo, Deployment, ProxyKind } from "../api.ts";
import { api } from "../api.ts";
import { cn } from "../lib/utils.ts";
import { useApp } from "../context.ts";
import { withEnums } from "../../src/values.ts";
import type { FormCtx, Param } from "./AbiForm.tsx";
import { AbiForm, defaultValues } from "./AbiForm.tsx";
import { Hex, Natspec, Ver } from "./common.tsx";
import { loadDetail } from "./ContractDialog.tsx";
import { Section } from "./Section.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/**
 * The form's proxy choices: on or off, the kind (unset for the default, see defaultKind) and an
 * ownable one's owner, the initializer (a signature, "" for none, unset for the
 * default) and its arguments; when the label is already a proxy, upgrade it (the default) or deploy
 * a new one, and what to call on upgrading (a signature, unset for none) with its arguments.
 */
export type ProxyDraft = { on: boolean; kind?: ProxyKind; owner?: string; initializer?: string; args: unknown[]; mode?: "upgrade" | "new"; call?: string; callArgs?: unknown[] };

/** GET /api/implementation */
export type Implementation = {
	label: string;
	/** an implementation with this build's code, on chain: reused */
	record: { label: string; version: number; address: Address } | null;
	/** the proxy that would be deployed for UUPS: the project's ERC1967Proxy, or quench's bundled one */
	proxy: { contract: string; bundled: boolean };
	/** the label's latest record, when it's a proxy that can be upgraded (`implementation` is what it points at on chain) */
	existing: {
		kind: ProxyKind;
		label: string;
		version: number;
		address: Address;
		implementation: Address;
		implementationLabel?: string;
		implementationVersion?: number;
		/** this contract's storage layout against the proxy's: what it would read wrong */
		layout: { error?: string; warnings: string[] };
	} | null;
};

/** The implementation behind `label` (`<label>Impl`), reloaded when deployments change. */
export function useImplementation(contract: ContractInfo, label: string, on: boolean): Implementation | undefined {
	const app = useApp();
	const [impl, setImpl] = useState<Implementation>();
	useEffect(() => {
		if (!on) return setImpl(undefined);
		let live = true;
		api<Implementation>(`/api/implementation?contract=${encodeURIComponent(contract.id)}&label=${encodeURIComponent(`${label}Impl`)}&proxy=${encodeURIComponent(label)}`).then((r) => live && setImpl(r), () => {});
		return () => void (live = false);
	}, [contract.id, label, on, app.refreshKey]);
	return impl;
}

/** A function's NatSpec: @notice, @dev and @param by name. */
export type FnDoc = { notice?: string; details?: string; params?: Record<string, string> };

/** The functions an initializer can be (the contract's state-changing functions), and their NatSpec by signature. */
export function useWrites(contract: ContractInfo): { fns: AbiFunction[]; docs: Record<string, FnDoc> } | undefined {
	const [writes, setWrites] = useState<{ fns: AbiFunction[]; docs: Record<string, FnDoc> }>();
	useEffect(() => {
		let live = true;
		loadDetail(contract.id).then(
			(d) =>
				live &&
				setWrites({
					fns: d.abi
						.filter((x): x is AbiFunction => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
						.map((f) => ({ ...f, inputs: withEnums(f.inputs, contract.enums) })),
					docs: d.docs.methods,
				}),
			() => {},
		);
		return () => void (live = false);
	}, [contract.id, contract.enums]);
	return writes;
}

/** UUPS when the contract can upgrade itself, else ownable: a UUPS proxy could never be upgraded. */
export function defaultKind(fns: AbiFunction[] | undefined): ProxyKind {
	return !fns || fns.some((f) => ["upgradeToAndCall(address,bytes)", "upgradeTo(address)"].includes(toFunctionSignature(f))) ? "erc1967" : "ownable";
}

/** The ownable proxy's owner, as a form field. */
export const OWNER_PARAM: readonly Param[] = [{ name: "owner", type: "address" }];

/** The initializer to call: the one chosen, else `initialize` when there's exactly one; undefined for none. */
export function chosenInitializer(fns: AbiFunction[] | undefined, chosen: string | undefined): AbiFunction | undefined {
	if (!fns || chosen === "") return undefined;
	if (chosen) return fns.find((f) => toFunctionSignature(f) === chosen);
	const init = fns.filter((f) => f.name === "initialize");
	return init.length === 1 ? init[0] : undefined;
}

/**
 * A function the proxy calls on the implementation, and its arguments: the *Initializer* (once, as
 * the proxy is deployed) or, upgrading, the call made as it switches to the new implementation.
 */
export function CallSection({ title, blurb, fns, docs, fn, args, onChange, ctx }: {
	title: string;
	blurb: string;
	fns: AbiFunction[];
	/** NatSpec by signature */
	docs: Record<string, FnDoc>;
	fn?: AbiFunction;
	args: unknown[];
	/** a signature ("" for none) and its arguments */
	onChange(sig: string, args: unknown[]): void;
	ctx: FormCtx;
}) {
	const params = (fn?.inputs ?? []) as readonly Param[];
	const sig = fn ? toFunctionSignature(fn) : undefined;
	// own keys only: a plain object's "constructor" is Object's
	const doc = sig && Object.hasOwn(docs, sig) ? docs[sig] : undefined;
	// the function's fields: server errors come back as init.<path>
	const initCtx = useMemo<FormCtx>(
		() => ({ ...ctx, serverErrors: new Map([...ctx.serverErrors].filter(([k]) => k.startsWith("init.")).map(([k, v]) => [k.slice(5), v])) }),
		[ctx],
	);
	return (
		<Section title={title} icon={<Layers />}>
			<div className="grid gap-4">
				<p className="text-xs text-muted-foreground">{blurb}</p>
				<Select
					value={fn ? toFunctionSignature(fn) : "none"}
					onValueChange={(v) => {
						const next = v === "none" ? undefined : fns.find((f) => toFunctionSignature(f) === v);
						onChange(next ? toFunctionSignature(next) : "", defaultValues((next?.inputs ?? []) as readonly Param[]));
					}}
				>
					<SelectTrigger size="sm" className="w-full font-mono text-xs"><SelectValue /></SelectTrigger>
					<SelectContent>
						<SelectItem value="none" className="text-xs">none (no call)</SelectItem>
						{fns.map((f) => (
							<SelectItem key={toFunctionSignature(f)} value={toFunctionSignature(f)} className="font-mono text-xs">{toFunctionSignature(f)}</SelectItem>
						))}
					</SelectContent>
				</Select>
				{(doc?.notice || doc?.details) && (
					<div className="grid gap-1 border-l-2 border-comment/50 py-0.5 pl-3">
						{doc.notice && <p className="text-sm"><Natspec text={doc.notice} /></p>}
						{doc.details && <p className="text-xs"><Natspec text={doc.details} /></p>}
					</div>
				)}
				{params.length > 0 && <AbiForm params={params} values={args.length === params.length ? args : defaultValues(params)} onChange={(a) => onChange(sig!, a)} ctx={initCtx} docs={doc?.params} />}
			</div>
		</Section>
	);
}

/**
 * The proxies `contract` could upgrade: each label whose latest record is a proxy, those that
 * `contract`'s name extends first (Box for BoxV2), then by label.
 */
export function upgradable(deployments: readonly Deployment[], contract: string): Deployment[] {
	const latest = new Map<string, Deployment>();
	for (const d of deployments) if ((latest.get(d.label)?.version ?? 0) < d.version) latest.set(d.label, d);
	const kin = (d: Deployment) => (contract.startsWith(d.label) ? 0 : 1);
	return [...latest.values()].filter((d) => d.proxy).sort((a, b) => kin(a) - kin(b) || a.label.localeCompare(b.label));
}

/** Behind a proxy, with proxies on record: upgrade one of them, or deploy a new one. */
export function ProxyMode({ proxies, upgrading, label, contract, onUpgrade, onNew }: {
	proxies: Deployment[];
	/** upgrading `label` (one of `proxies`) */
	upgrading: boolean;
	label: string;
	contract: string;
	onUpgrade(label: string): void;
	onNew(): void;
}) {
	const isProxy = proxies.some((p) => p.label === label);
	return (
		<div className="-mt-1 grid gap-3 pl-6 text-sm">
			<div className="flex items-start gap-2">
				<input id="proxy-upgrade" type="radio" className="mt-1" name="proxy-mode" checked={upgrading} onChange={() => onUpgrade(isProxy ? label : proxies[0]!.label)} />
				<div className="grid min-w-0 flex-1 gap-1.5">
					<label htmlFor="proxy-upgrade">Upgrade a proxy</label>
					<Select value={upgrading ? label : ""} onValueChange={onUpgrade}>
						<SelectTrigger size="sm" className="w-full"><SelectValue placeholder="Choose one" /></SelectTrigger>
						<SelectContent>
							{proxies.map((p) => (
								<SelectItem key={p.label} value={p.label}>
									<span>{p.label} <Ver n={p.version} /></span>
									{p.proxy?.implementationLabel && p.proxy.implementationVersion !== undefined && (
										<span className="text-muted-foreground">→ {p.proxy.implementationLabel} <Ver n={p.proxy.implementationVersion} /></span>
									)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<span className="text-xs text-muted-foreground">Point it at this build's {contract}; it keeps its address and record.</span>
				</div>
			</div>
			<label className="flex items-start gap-2">
				<input type="radio" className="mt-1" name="proxy-mode" checked={!upgrading} onChange={onNew} />
				<span>
					Deploy a new proxy
					<span className="block text-xs text-muted-foreground">{label}{isProxy ? " at the next version" : ""}, with its own address and initializer.</span>
				</span>
			</label>
		</div>
	);
}

/** A new proxy: who upgrades it, the contract itself or the proxy's owner. */
export function ProxyKindChoice({ kind, owner, contract, upgradesItself, hasOwner, className, onChange, ctx }: {
	kind: ProxyKind;
	owner: string;
	contract: string;
	/** the contract has an upgrade function */
	upgradesItself: boolean;
	/** the contract has an owner() of its own, which an ownable proxy's hides */
	hasOwner: boolean;
	className?: string;
	onChange(patch: { kind?: ProxyKind; owner?: string }): void;
	ctx: FormCtx;
}) {
	// server errors about the owner come back as proxy.owner
	const ownerCtx = useMemo<FormCtx>(() => {
		const e = ctx.serverErrors.get("proxy.owner");
		return { ...ctx, serverErrors: new Map(e ? [["owner", e]] : []) };
	}, [ctx]);
	return (
		<div className={cn("-mt-1 grid gap-3 text-sm", className)}>
			<label className="flex items-start gap-2">
				<input type="radio" className="mt-1" name="proxy-kind" checked={kind === "erc1967"} onChange={() => onChange({ kind: "erc1967" })} />
				<span>
					UUPS
					<span className={cn("block text-xs", !upgradesItself && kind === "erc1967" ? "text-warning" : "text-muted-foreground")}>
						{upgradesItself ? `${contract} has the upgrade function, and decides who may call it.` : `${contract} has no upgradeToAndCall, so the proxy could never be upgraded.`}
					</span>
				</span>
			</label>
			<div className="flex items-start gap-2">
				<input id="proxy-ownable" type="radio" className="mt-1" name="proxy-kind" checked={kind === "ownable"} onChange={() => onChange({ kind: "ownable" })} />
				<div className="grid min-w-0 flex-1 gap-2">
					<label htmlFor="proxy-ownable">
						Ownable
						<span className="block text-xs text-muted-foreground">The proxy has an owner, who upgrades it: {contract} needs no upgrade code.</span>
						{hasOwner && <span className={cn("block text-xs", kind === "ownable" ? "text-warning" : "text-muted-foreground")}>{contract} has an owner() too, which can't be called through this proxy.</span>}
					</label>
					{kind === "ownable" && <AbiForm params={OWNER_PARAM} values={[owner]} onChange={([o]) => onChange({ owner: String(o ?? "") })} ctx={ownerCtx} docs={{ owner: "Who can upgrade the proxy, and hand it to someone else." }} />}
				</div>
			</div>
		</div>
	);
}

/** What the preview is about, behind a proxy: the implementation first, then the proxy (or the upgrade). */
export function ProxyStep({ impl, kind, label, upgrading }: { impl: Implementation; kind: ProxyKind; label: string; upgrading: boolean }) {
	const proxyName = kind === "ownable" ? "quench's OwnableProxy" : impl.proxy.bundled ? "quench's ERC1967Proxy" : "your build's ERC1967Proxy";
	const ex = upgrading ? impl.existing : null;
	const was = ex && (ex.implementationLabel && ex.implementationVersion !== undefined ? <>{ex.implementationLabel} <Ver n={ex.implementationVersion} /></> : <Hex value={ex.implementation} short />);
	if (ex && impl.record && impl.record.address.toLowerCase() === ex.implementation.toLowerCase()) {
		return (
			<div className="grid gap-1 rounded-md bg-success/10 px-3 py-2 text-sm">
				<span className="font-medium text-success">Nothing to upgrade</span>
				<span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
					{ex.label} <Ver n={ex.version} /> already points at this build's code: {impl.record.label} <Ver n={impl.record.version} />
				</span>
			</div>
		);
	}
	return (
		<div className="grid gap-1 rounded-md bg-primary/10 px-3 py-2 text-sm">
			{impl.record ? (
				<>
					<span className="font-medium text-primary">Step 2 of 2: {ex ? "the upgrade" : "the proxy"}</span>
					<span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
						{ex ? (
							<>{ex.label} <Ver n={ex.version} /> <Hex value={ex.address} short /> from {was} to {impl.record.label} <Ver n={impl.record.version} /></>
						) : (
							<>{proxyName}, pointing at {impl.record.label} <Ver n={impl.record.version} /> <Hex value={impl.record.address} short /></>
						)}
					</span>
				</>
			) : (
				<>
					<span className="font-medium text-primary">Step 1 of 2: the implementation</span>
					<span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
						{ex ? <>Recorded as {impl.label}, then {ex.label} <Ver n={ex.version} /> is upgraded to it from {was}</> : <>Recorded as {impl.label}. Then {label} is deployed as {proxyName}, pointing at it.</>}
					</span>
				</>
			)}
		</div>
	);
}
