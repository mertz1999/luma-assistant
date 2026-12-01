import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Puzzle, RefreshCw, X } from "lucide-react";
import type { RunRunner, SkillListItem } from "@luma/shared";
import { extensionAction, getExtensions } from "@/lib/extensions";
import { request } from "@/lib/api";
import { Button } from "@/components/ui/button";

type Tab = "skills" | "plugins" | "apps";
export function Extensions({ open, setOpen, runner: chatRunner, workspace, onUse, onChanged }: {
  open: boolean; setOpen: (value: boolean) => void; runner: RunRunner; workspace: string;
  onUse: (item: SkillListItem) => void; onChanged: () => void;
}): JSX.Element {
  const [runner, setRunner] = useState<"codex" | "claude">(chatRunner === "claude" ? "claude" : "codex");
  const [tab, setTab] = useState<Tab>("skills");
  const [search, setSearch] = useState("");
  const [pluginName, setPluginName] = useState("");
  const [source, setSource] = useState("");
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const client = useQueryClient();
  useEffect(() => { if (open) setRunner(chatRunner === "claude" ? "claude" : "codex"); }, [open, chatRunner]);
  const catalog = useQuery({ queryKey: ["extensions", runner, workspace, available], queryFn: () => getExtensions(runner, workspace, false, available), enabled: open, refetchInterval: open ? 60_000 : false, staleTime: 15_000 });
  const items = useMemo(() => (catalog.data?.[tab] || []).filter(item => `${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase())), [catalog.data, tab, search]);
  async function refresh(): Promise<void> {
    setError(null);
    try { const data = await getExtensions(runner, workspace, true, available); client.setQueryData(["extensions", runner, workspace, available], data); onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not refresh extensions."); }
  }
  async function act(action: string, id: string): Promise<void> {
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await extensionAction(runner, workspace, action, id);
      if (result.url) window.open(result.url, "_blank", "noopener,noreferrer");
      setNotice(result.url ? "Finish connecting in your browser, then refresh." : "Saved. Your next message will use the updated extensions.");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update the extension."); }
    finally { setBusy(false); }
  }
  return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
    <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[min(760px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-card-border bg-surface-1 p-5 shadow-xl">
      <div className="flex items-start justify-between gap-3"><div><Dialog.Title className="flex items-center gap-2 text-lg font-semibold"><Puzzle size={20} />Extensions</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-foreground/65">Skills, plugins, and connected apps available on this {catalog.data?.host === "desktop" ? "Mac" : "server"}.</Dialog.Description></div>
        <Dialog.Close asChild><Button variant="ghost" size="sm" aria-label="Close extensions"><X size={18} /></Button></Dialog.Close></div>
      <div className="my-4 flex flex-wrap items-center gap-2">
        <select aria-label="Extensions runner" value={runner} onChange={e => { setRunner(e.target.value as "codex" | "claude"); setError(null); }} className="rounded-md border border-card-border bg-surface-2 px-2 py-1.5 text-sm"><option value="codex">Codex</option><option value="claude">Claude</option></select>
        <input aria-label="Search extensions" placeholder="Search extensions" value={search} onChange={e => setSearch(e.target.value)} className="min-w-0 flex-1 rounded-md border border-card-border bg-surface-2 px-3 py-1.5 text-sm" />
        <Button size="sm" variant="ghost" disabled={busy || catalog.isFetching} onClick={() => void refresh()}><RefreshCw size={14} className={catalog.isFetching ? "animate-spin" : ""} /><span className="ml-1">Refresh</span></Button>
      </div>
      <div role="tablist" aria-label="Extension types" className="mb-3 flex gap-1 border-b border-card-border">{(["skills", "plugins", "apps"] as const).map(value => <button key={value} role="tab" aria-selected={tab === value} onClick={() => setTab(value)} className={`px-3 py-2 text-sm capitalize ${tab === value ? "border-b-2 border-brand font-semibold text-brand" : "text-foreground/65"}`}>{value} <span className="ml-1 text-xs">{catalog.data?.[value].length ?? ""}</span></button>)}</div>
      {tab === "plugins" ? <div className="mb-3 space-y-2"><div className="flex gap-2"><input aria-label="Plugin to install" placeholder="plugin-name@marketplace" value={pluginName} onChange={e => setPluginName(e.target.value)} className="min-w-0 flex-1 rounded-md border border-card-border bg-surface-2 px-3 py-1.5 text-sm" /><Button size="sm" disabled={busy || !pluginName.trim()} onClick={() => void act("install", pluginName.trim())}>Install</Button></div><label className="flex items-center gap-2 text-xs text-foreground/65"><input type="checkbox" checked={available} onChange={e => setAvailable(e.target.checked)} />Browse available plugins</label></div> : null}
      {tab !== "apps" ? <div className="mb-3 flex gap-2"><input aria-label={tab === "skills" ? "Skill folder path" : "Marketplace source"} placeholder={tab === "skills" ? "Skill folder path on this host" : "Marketplace HTTPS repository URL or folder"} value={source} onChange={e => setSource(e.target.value)} className="min-w-0 flex-1 rounded-md border border-card-border bg-surface-2 px-3 py-1.5 text-sm" /><Button size="sm" variant="ghost" disabled={busy || !source.trim()} onClick={() => void act(tab === "skills" ? "install-skill" : "marketplace-add", source.trim())}>{tab === "skills" ? "Install skill" : "Add marketplace"}</Button></div> : null}
      {tab === "apps" ? <p className="mb-3 text-xs text-foreground/60">Account connections and locally configured MCP servers. Connect a service through the runner's account to make its tools available here.</p> : null}
      {error || catalog.error ? <p role="alert" className="mb-3 text-sm text-danger-fg">{error || (catalog.error as Error).message}</p> : null}
      {notice ? <p role="status" className="mb-3 text-sm text-foreground/70">{notice}</p> : null}
      {catalog.data?.errors.map(value => <p key={value} role="status" className="mb-2 text-xs text-foreground/60">{value}</p>)}
      <div role="tabpanel" className="min-h-0 flex-1 space-y-2 overflow-y-auto">
        {catalog.isPending ? <p role="status" className="py-10 text-center text-sm text-foreground/65">Reading {runner === "codex" ? "Codex" : "Claude"} extensions…</p> : items.length === 0 ? <p className="py-10 text-center text-sm text-foreground/65">No {tab} found for this runner and folder.</p> : items.map(item => <div key={item.id} className="rounded-lg border border-card-border p-3">
          <div className="flex items-start justify-between gap-3"><div className="min-w-0"><p className="break-words text-sm font-semibold">{item.name}</p><p className="mt-1 line-clamp-3 text-xs text-foreground/65">{item.description}</p><p className="mt-1 text-[11px] text-foreground/50">{item.scope}{"source" in item ? ` · ${item.source}` : ""}{"version" in item && item.version ? ` · ${item.version}` : ""} · {item.enabled ? "Enabled" : "Disabled"}{"callable" in item && item.callable === false ? " · Unavailable" : ""}</p></div>
          <div className="flex shrink-0 flex-wrap justify-end gap-1">
            {"installed" in item ? <>{!item.installed ? <Button size="sm" disabled={busy} onClick={() => void act("install", item.id)}>Install</Button> : <><Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(item.enabled ? "disable" : "enable", item.id)}>{item.enabled ? "Disable" : "Enable"}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("update", item.id)}>Update</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (window.confirm(`Remove ${item.name} from ${runner} on this host?`)) void act("remove", item.id); }}>Remove</Button></>}</> : <><Button size="sm" disabled={!item.enabled || item.callable === false} onClick={() => { onUse(item); setOpen(false); }}>Use</Button>{item.kind === "app" && item.callable === false ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("connect", item.id)}>Connect</Button> : null}{item.kind === "app" && item.path.startsWith("app://") && runner === "codex" ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(item.enabled ? "app-disable" : "app-enable", item.id)}>{item.enabled ? "Disable" : "Enable"}</Button> : null}{item.kind === "skill" && runner === "codex" ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(item.enabled ? "skill-disable" : "skill-enable", item.id)}>{item.enabled ? "Disable" : "Enable"}</Button> : null}</>}
          </div></div>
        </div>)}
      </div>
      <p className="mt-3 text-xs text-foreground/55">{runner === "codex" ? "Type $ to choose a skill or app." : "Type / to choose a Claude command or skill. Apps use their connected tools."} Installations and connections are separate on each host.</p>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}

type Waiting = { id: string; title: string; detail: string; url?: string; questions: { id: string; text: string; options?: string[]; multi?: boolean }[] };
export function NativeRequestDialog(): JSX.Element | null {
  const query = useQuery({ queryKey: ["native-requests"], queryFn: () => request<{ requests: Waiting[] }>("/api/extension-requests"), refetchInterval: 2500 });
  const pending = query.data?.requests[0];
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setAnswers({}); setError(null); }, [pending?.id]);
  if (!pending) return null;
  async function respond(accept: boolean): Promise<void> {
    if (!pending) return; setBusy(true); setError(null);
    try { await request(`/api/extension-requests/${pending.id}`, { method: "POST", body: JSON.stringify({ accept, answers }) }); await query.refetch(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not send your response."); } finally { setBusy(false); }
  }
  return <Dialog.Root open><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[60] bg-black/50" /><Dialog.Content className="fixed left-1/2 top-1/2 z-[60] max-h-[85dvh] w-[min(520px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-xl border border-card-border bg-surface-1 p-5 shadow-xl">
    <Dialog.Title className="text-lg font-semibold">{pending.title}</Dialog.Title><Dialog.Description className="mt-2 whitespace-pre-wrap break-words text-sm text-foreground/70">{pending.detail || "The runner is waiting for your response."}</Dialog.Description>
    {pending.url && /^https?:\/\//.test(pending.url) ? <a href={pending.url} target="_blank" rel="noreferrer" className="my-2 block text-sm text-brand underline">Open app authorization</a> : null}
    {pending.questions.map(q => <fieldset key={q.id} className="mt-4"><legend className="mb-2 text-sm font-medium">{q.text}</legend>{q.options?.length ? <div className="space-y-1">{q.options.map(option => <label key={option} className="flex items-center gap-2 text-sm"><input type={q.multi ? "checkbox" : "radio"} name={q.id} checked={(answers[q.id] || []).includes(option)} onChange={e => setAnswers(a => ({ ...a, [q.id]: q.multi ? e.target.checked ? [...(a[q.id] || []), option] : (a[q.id] || []).filter(v => v !== option) : [option] }))} />{option}</label>)}</div> : null}<input aria-label={`${q.text} answer`} placeholder={q.options?.length ? "Or enter your answer" : "Your answer"} className="mt-2 w-full rounded border border-card-border bg-surface-2 px-3 py-2 text-sm" value={q.options?.includes(answers[q.id]?.[0]) ? "" : answers[q.id]?.[0] || ""} onChange={e => setAnswers(a => ({ ...a, [q.id]: [e.target.value] }))} /></fieldset>)}
    {error ? <p role="alert" className="mt-3 text-sm text-danger-fg">{error}</p> : null}<div className="mt-5 flex justify-end gap-2"><Button variant="ghost" disabled={busy} onClick={() => void respond(false)}>Decline</Button><Button disabled={busy || pending.questions.some(q => !answers[q.id]?.some(Boolean))} onClick={() => void respond(true)}>Continue</Button></div>
  </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
