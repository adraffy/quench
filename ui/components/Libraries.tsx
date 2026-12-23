// The libraries a contract links: for each, which deployment of it to link to (where quench and
// forge script deploy it, a recorded deployment, or any address), and a button to deploy it first.

import { AlertTriangle, BookMarked, CheckCircle2, Loader2, Rocket } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import type { Address } from "viem";
import type { ContractInfo, LibrarySlot, PendingDeploy, PrepareResult, Verifier } from "../api.ts";
import { api, ApiError } from "../api.ts";
import { useApp } from "../context.ts";
import { cn } from "../lib/utils.ts";
import type { CallsResult } from "../wallet.ts";
import { batchSupport, callsStatus, isUserRejection, sendCalls, sendTransaction, useWallet } from "../wallet.ts";
import { Hex, Hint, Ver } from "./common.tsx";
import { Section, SectionDivider } from "./Section.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

/** What the form picked for a library: a choice's address, "other" (then `other` is typed), or "" for the default. */
export type LibraryPick = { pick: string; other?: string };

/** The addresses to send to /api/prepare (a library left on its default isn't sent). */
export function chosenLibraries(picks: Record<string, LibraryPick> | undefined): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	for (const [fqn, p] of Object.entries(picks ?? {})) {
		const v = p.pick === "other" ? p.other?.trim() : p.pick;
		if (v) out[fqn] = v;
	}
	return Object.keys(out).length ? out : undefined;
}

export function LibrariesSection({ contract, picks, onChange, used, errors, verifyAfter }: {
	contract: ContractInfo;
	picks: Record<string, LibraryPick>;
	onChange(fqn: string, pick: LibraryPick): void;
	/** what the last preview linked */
	used?: Record<string, Address>;
	errors: Map<string, string>;
	verifyAfter: Verifier[];
}) {
	const app = useApp();
	const [slots, setSlots] = useState<LibrarySlot[]>();
	useEffect(() => {
		let live = true;
		api<LibrarySlot[]>(`/api/libraries?contract=${encodeURIComponent(contract.id)}`).then((s) => live && setSlots(s), () => {});
		return () => {
			live = false;
		};
	}, [contract.id, app.refreshKey]);
	if (!contract.links?.length) return null;
	const missing = (slots ?? []).filter(notDeployed);
	const nested = missing.some((s) => app.contracts.find((c) => c.id === s.contract)?.links?.length);
	return (
		<Section title="Libraries" icon={<BookMarked />} help="libraries">
			<div className="grid gap-4">
				{(missing.length > 1 || nested) && (
					<DeployAll
						slots={missing}
						verifyAfter={verifyAfter}
						onDeployed={(fqn, address) => onChange(fqn, { pick: address })}
					/>
				)}
				{(slots ?? []).map((s, i) => (
					<Fragment key={s.fqn}>
						{i > 0 && <SectionDivider />}
						<Slot n={slots!.length > 1 ? i + 1 : undefined} slot={s} pick={picks[s.fqn] ?? { pick: "" }} onChange={(p) => onChange(s.fqn, p)} used={used?.[s.fqn]} error={errors.get(`libraries.${s.fqn}`)} verifyAfter={verifyAfter} />
					</Fragment>
				))}
				{!slots && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Looking for deployments…</p>}
			</div>
		</Section>
	);
}

function Slot({ n, slot, pick, onChange, used, error, verifyAfter }: {
	/** its number, when there are several */
	n?: number;
	slot: LibrarySlot;
	pick: LibraryPick;
	onChange(p: LibraryPick): void;
	used?: Address;
	error?: string;
	verifyAfter: Verifier[];
}) {
	const selected = pick.pick === "other" ? "other" : (pick.pick || slot.default || "").toLowerCase();
	const name = `lib-${slot.fqn}`;
	return (
		<div className="grid min-w-0 gap-2">
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
				{n !== undefined && <span className="font-mono text-sm text-muted-foreground">{n}.</span>}
				<span className="font-medium">{slot.name}</span>
				<span className="truncate font-mono text-xs text-muted-foreground" title={slot.fqn}>{slot.fqn.slice(0, slot.fqn.lastIndexOf(":"))}</span>
			</div>
			<div className="grid gap-1.5 text-sm">
				{slot.choices.map((c) => {
					const key = c.address.toLowerCase();
					const differs = c.records.length > 0 && !c.deterministic && !c.records.some((r) => r.sameCode);
					return (
						<label key={key} className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1", !c.onChain && "text-muted-foreground")}>
							<input type="radio" name={name} disabled={!c.onChain} checked={selected === key} onChange={() => onChange({ pick: c.address })} />
							{/* the full address, except on phones where it wouldn't fit beside the radio */}
							<Hex value={c.address} short className="sm:hidden" />
							<Hex value={c.address} nowrap className="hidden sm:inline-flex" />
							{c.records.map((r) => (
								<span key={`${r.label}@${r.version}`} className="whitespace-nowrap">{r.label} <Ver n={r.version} /></span>
							))}
							{c.deterministic && (
								<Hint tip="Where quench and forge script deploy this build's library: CREATE2 through the deterministic deployer with salt 0. It depends only on the code, so it's the same on every chain.">
									<span className="text-xs text-muted-foreground">salt 0</span>
								</Hint>
							)}
							{differs && <span className="flex items-center gap-1 text-xs text-warning"><AlertTriangle className="size-3" /> other code than this build</span>}
							{c.onChain ? (
								used?.toLowerCase() === key && <CheckCircle2 className="size-3.5 text-success" aria-label="linked" />
							) : c.deterministic && slot.contract ? (
								<DeployLibrary slot={slot} verifyAfter={verifyAfter} onSent={() => onChange({ pick: c.address })} />
							) : (
								<span className="text-xs">no code on this chain</span>
							)}
						</label>
					);
				})}
				<label className="flex items-center gap-2">
					<input type="radio" name={name} checked={selected === "other"} onChange={() => onChange({ pick: "other", other: pick.other })} />
					Other address
				</label>
				{selected === "other" && (
					<Input
						className={cn("font-mono text-xs", error && "border-destructive")}
						spellCheck={false}
						autoComplete="off"
						placeholder={`0x… address of a deployed ${slot.name}`}
						autoFocus={!pick.other}
						value={pick.other ?? ""}
						onChange={(e) => onChange({ pick: "other", other: e.target.value })}
						aria-invalid={!!error}
					/>
				)}
			</div>
			{error && <div className="text-xs text-destructive">{error}</div>}
		</div>
	);
}

/** A library slot whose salt-0 address has no code yet (and that quench can deploy). */
const notDeployed = (s: LibrarySlot) => !!s.contract && s.choices.some((c) => c.deterministic && !c.onChain);

type Missing = { slot: LibrarySlot; links: string[] };

/**
 * The libraries to deploy for `slots`, deepest first: each missing library's own libraries that
 * aren't deployed either come before it (its address, and its prepare, need them on chain).
 */
async function missingInOrder(slots: LibrarySlot[]): Promise<Missing[]> {
	const out: Missing[] = [];
	const seen = new Set<string>();
	const visit = async (slot: LibrarySlot) => {
		if (seen.has(slot.fqn) || !notDeployed(slot)) return;
		seen.add(slot.fqn);
		const inner = await api<LibrarySlot[]>(`/api/libraries?contract=${encodeURIComponent(slot.contract!)}`);
		for (const s of inner) await visit(s);
		out.push({ slot, links: inner.filter(notDeployed).map((s) => s.fqn) });
	};
	for (const s of slots) await visit(s);
	return out;
}

/**
 * Deploy every missing library at once: one EIP-5792 batch when the wallet takes one and none of
 * them needs another (still missing) on chain first; otherwise one transaction at a time, deepest first.
 */
function DeployAll({ slots, verifyAfter, onDeployed }: { slots: LibrarySlot[]; verifyAfter: Verifier[]; onDeployed(fqn: string, address: Address): void }) {
	const app = useApp();
	const w = useWallet();
	const [busy, setBusy] = useState<string>();
	const [error, setError] = useState<string>();
	const chainId = app.session.chain.id;
	const realMainnet = chainId === 1 && !app.session.anvil;

	async function go() {
		if (!w.account) return;
		setError(undefined);
		const verify = app.session.anvil ? [] : verifyAfter.filter((v) => !app.session.verifiers[v]);
		const prepareOne = async (m: Missing) => {
			const p = await api<PrepareResult>("/api/prepare", { contract: m.slot.contract, args: [], method: "create2", from: w.account });
			if (!p.ok || !p.tx || !p.prepareId) throw new Error(`${m.slot.name}: ${p.errors[0]?.message ?? "can't deploy it"}`);
			return p;
		};
		const done = (m: Missing, p: PrepareResult) => p.predictedAddress && onDeployed(m.slot.fqn, p.predictedAddress);
		try {
			setBusy("Looking for what's missing…");
			const todo = await missingInOrder(slots);
			const batch = todo.length > 1 && todo.every((m) => m.links.length === 0) ? await batchSupport(chainId) : null;
			if (batch) {
				setBusy(`Preparing ${todo.length} libraries…`);
				const prepared = await Promise.all(todo.map(prepareOne));
				setBusy("Confirm the batch in your wallet…");
				const id = await sendCalls(chainId, prepared.map((p) => ({ to: p.tx!.to!, data: p.tx!.data, value: p.tx!.value })));
				setBusy("Waiting for the batch…");
				let status: CallsResult | undefined;
				for (let i = 0; i < 1800; i++) {
					status = await callsStatus(id);
					if (status && status.status >= 200) break;
					await new Promise((r) => setTimeout(r, 1000));
				}
				if (!status || (status.status !== 200 && status.status !== 600)) throw new Error(`the batch didn't go through (status ${status?.status ?? "unknown"})`);
				// one receipt for all the calls when the wallet sent them as one transaction
				const one = status.receipts.length === 1;
				for (const [i, p] of prepared.entries()) {
					const hash = (one ? status.receipts[0] : status.receipts[i])?.transactionHash;
					if (!hash) continue;
					const { pending } = await api<{ pending: PendingDeploy }>("/api/submitted", { prepareId: p.prepareId, txHash: hash, background: true, verify });
					app.trackPending(pending);
					done(todo[i]!, p);
				}
			} else {
				for (const [i, m] of todo.entries()) {
					setBusy(`Deploying ${m.slot.name} (${i + 1} of ${todo.length})…`);
					const p = await prepareOne(m);
					const hash = await sendTransaction({ to: p.tx!.to, data: p.tx!.data, value: BigInt(p.tx!.value) });
					// wait until it's recorded: the next one may link it
					await api("/api/submitted", { prepareId: p.prepareId, txHash: hash, verify });
					done(m, p);
				}
			}
			await app.refreshDeployments();
		} catch (err) {
			if (!isUserRejection(err)) setError(err instanceof ApiError ? err.message : (err as Error).message.split("\n")[0]);
		}
		setBusy(undefined);
	}

	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
			<span className="text-muted-foreground">{busy ?? (slots.length > 1 ? `${slots.length} libraries aren't deployed on ${app.session.chain.name} yet.` : "This library needs another that isn't deployed yet.")}</span>
			<Button
				type="button"
				size="sm"
				variant={realMainnet ? "destructive" : "default"}
				className="ml-auto h-7"
				disabled={!w.account || !!busy}
				title={w.account ? undefined : "connect a wallet"}
				onClick={go}
			>
				{busy ? <Loader2 className="animate-spin" /> : <Rocket />} Deploy all
			</Button>
			{error && <span className="basis-full text-xs text-destructive">{error}</span>}
		</div>
	);
}

/** Deploy the build's library where it links from (salt 0), right from the slot. */
function DeployLibrary({ slot, verifyAfter, onSent }: { slot: LibrarySlot; verifyAfter: Verifier[]; onSent(): void }) {
	const app = useApp();
	const w = useWallet();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const sending = app.pending.some((p) => p.contract === slot.contract && p.status === "pending");

	async function go() {
		if (!w.account || !slot.contract) return;
		setBusy(true);
		setError(undefined);
		try {
			const verify = app.session.anvil ? [] : verifyAfter.filter((v) => !app.session.verifiers[v]);
			const p = await api<PrepareResult>("/api/prepare", { contract: slot.contract, args: [], method: "create2", from: w.account });
			if (p.onChain && p.prepareId) {
				await api("/api/adopt", { prepareId: p.prepareId, verify });
				onSent();
				await app.refreshDeployments();
			} else if (!p.ok || !p.tx || !p.prepareId) {
				setError(p.errors[0]?.message ?? "can't deploy it");
			} else {
				const hash = await sendTransaction({ to: p.tx.to, data: p.tx.data, value: BigInt(p.tx.value) });
				const { pending } = await api<{ pending: PendingDeploy }>("/api/submitted", { prepareId: p.prepareId, txHash: hash, background: true, verify });
				app.trackPending(pending);
				onSent();
			}
		} catch (err) {
			if (!isUserRejection(err)) setError(err instanceof ApiError ? err.message : (err as Error).message.split("\n")[0]);
		}
		setBusy(false);
	}

	return (
		<span className="flex items-center gap-2">
			<span className="text-xs">not deployed</span>
			<Button
				type="button"
				size="sm"
				// like the main Deploy button: the primary color, red when it sends on real mainnet
				variant={app.session.chain.id === 1 && !app.session.anvil ? "destructive" : "default"}
				className="h-7"
				disabled={!w.account || busy || sending}
				title={w.account ? undefined : "connect a wallet"}
				onClick={(e) => {
					e.preventDefault();
					go();
				}}
			>
				{busy || sending ? <Loader2 className="animate-spin" /> : <Rocket />} Deploy
			</Button>
			{error && <span className="text-xs text-destructive">{error}</span>}
		</span>
	);
}
