import React, { useState } from "react";
import { Check, Copy, FileText, FolderOpen, MapPin } from "lucide-react";
import type { FileCitation as Citation } from "@/lib/file-citations";

export function FileCitation({ citation, allowLocalFiles = true }: { citation: Citation; allowLocalFiles?: boolean }): JSX.Element {
  const [showPath, setShowPath] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bridge = typeof window === "undefined" ? undefined : window.lumaDesktop;
  const canReveal = allowLocalFiles && bridge?.isLocal && Boolean(bridge.revealLocalFile);

  async function reveal(): Promise<void> {
    if (!canReveal || !bridge?.revealLocalFile) return;
    setRevealing(true); setError(null);
    try { await bridge.revealLocalFile(citation.path); }
    catch (cause) {
      setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : "Could not reveal this file.");
    } finally { setRevealing(false); }
  }

  async function copyPath(): Promise<void> {
    setError(null);
    try { await navigator.clipboard.writeText(citation.path); setCopied(true); }
    catch { setShowPath(true); setError("Select the path below to copy it."); }
  }

  return (
    <span role="group" aria-label={`File citation: ${citation.name}`} className="my-1 inline-flex w-full max-w-xl flex-col gap-2 rounded-xl border border-card-border bg-surface-2 p-3 align-middle not-italic" dir="ltr">
      <span className="flex min-w-0 items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-card-border bg-surface-1 text-brand"><FileText className="h-5 w-5" aria-hidden="true" /></span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium leading-5 text-foreground">{citation.name}</span>
          <span className="block text-xs leading-5 text-foreground/70">Referenced file</span>
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 text-xs">
        {canReveal ? <button type="button" className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-control px-2.5 font-medium text-foreground hover:bg-control-hover disabled:opacity-50" disabled={revealing} onClick={() => void reveal()}><FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />{revealing ? "Opening Finder…" : "Show in Finder"}</button> : null}
        <button type="button" aria-expanded={showPath} className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-2.5 text-foreground/70 hover:bg-control hover:text-foreground" onClick={() => setShowPath(value => !value)}><MapPin className="h-3.5 w-3.5" aria-hidden="true" />{showPath ? "Hide path" : "Show path"}</button>
        <button type="button" className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-2.5 text-foreground/70 hover:bg-control hover:text-foreground" onClick={() => void copyPath()}>{copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}{copied ? "Copied" : "Copy path"}</button>
      </span>
      {showPath ? <span className="select-text break-all rounded-md border border-card-border bg-surface-1 px-2.5 py-2 font-mono text-xs leading-5 text-foreground/75">{citation.path}</span> : null}
      {error ? <span role="alert" className="text-xs text-danger-fg">{error}</span> : null}
      <span role="status" className="sr-only">{copied ? "File path copied to clipboard" : ""}</span>
    </span>
  );
}
