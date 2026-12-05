// Deploying behind an ERC-1967 proxy from the picker, or upgrading one. The implementation goes first
// (or an existing one with this build's code is reused), then the proxy, which calls the initializer,
// or the upgrade, which points the recorded proxy at it: two steps, each with its own preview, since
// the second can't be simulated before the implementation exists.

import { Layers } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AbiFunction, Address } from "viem";
import { toFunctionSignature } from "viem";
import type { ContractInfo } from "../api.ts";
import { api } from "../api.ts";
import { useApp } from "../context.ts";
import type { FormCtx, Param } from "./AbiForm.tsx";
import { AbiForm, defaultValues } from "./AbiForm.tsx";
import { Hex, Ver } from "./common.tsx";
import { loadDetail } from "./ContractDialog.tsx";
import { Section } from "./Section.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/**
 * The form's proxy choices: on or off, the initializer (a signature, "" for none, unset for the
 * default) and its arguments; when the label is already a proxy, upgrade it (the default) or deploy
 * a new one, and what to call on upgrading (a signature, unset for none) with its arguments.
 */
export type ProxyDraft = { on: boolean; initializer?: string; args: unknown[]; mode?: "upgrade" | "new"; call?: string; callArgs?: unknown[] };

/** GET /api/implementation */
export type Implementation = {
	label: string;
	/** an implementation with this build's code, on chain: reused */
	record: { label: string; version: number; address: Address } | null;
	/** the proxy that would be deployed: the project's ERC1967Proxy, or quench's bundled one */
	proxy: { contract: string; bundled: boolean };
	/** the label's latest record, when it's a proxy that can be upgraded (`implementation` is what it points at on chain) */
	existing: { label: string; version: number; address: Address; implementation: Address; implementationLabel?: string; implementationVersion?: number } | null;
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

/** The functions an initializer can be: the contract's state-changing functions. */
export function useWrites(contract: ContractInfo): AbiFunction[] | undefined {
	const [fns, setFns] = useState<AbiFunction[]>();
	useEffect(() => {
		let live = true;
		loadDetail(contract.id).then(
			(d) => live && setFns(d.abi.filter((x): x is AbiFunction => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")),
			() => {},
		);
		return () => void (live = false);
	}, [contract.id]);
	return fns;
}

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
export function CallSection({ title, blurb, fns, fn, args, onChange, ctx }: {
	title: string;
	blurb: string;
	fns: AbiFunction[];
	fn?: AbiFunction;
	args: unknown[];
	/** a signature ("" for none) and its arguments */
	onChange(sig: string, args: unknown[]): void;
	ctx: FormCtx;
}) {
	const params = (fn?.inputs ?? []) as readonly Param[];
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
				{params.length > 0 && <AbiForm params={params} values={args.length === params.length ? args : defaultValues(params)} onChange={(a) => onChange(toFunctionSignature(fn!), a)} ctx={initCtx} />}
			</div>
		</Section>
	);
}

/** What the preview is about, behind a proxy: the implementation first, then the proxy (or the upgrade). */
export function ProxyStep({ impl, label, upgrading }: { impl: Implementation; label: string; upgrading: boolean }) {
	const proxyName = impl.proxy.bundled ? "quench's ERC1967Proxy" : "your build's ERC1967Proxy";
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
