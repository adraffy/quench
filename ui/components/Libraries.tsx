// The libraries a contract links: for each, which deployment of it to link to (where quench and
// forge script deploy it, a recorded deployment, or any address), and a button to deploy it first.

import { AlertTriangle, BookMarked, CheckCircle2, Loader2, Rocket } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import type { Address } from "viem";
import type { ContractInfo, LibrarySlot, PendingDeploy, PrepareResult, Verifier } from "../api.ts";
import { api, ApiError } from "../api.ts";
import { useApp } from "../context.ts";
import { cn } from "../lib/utils.ts";
import { isUserRejection, sendTransaction, useWallet } from "../wallet.ts";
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
	return (
		<Section title="Libraries" icon={<BookMarked />}>
			<div className="grid gap-4">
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
