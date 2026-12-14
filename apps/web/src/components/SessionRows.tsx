import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import type { RunStatus } from "@luma/shared";
import { cn } from "@/lib/utils";

export function SessionRows({ sessions, selectedSessionId, onSelectSession, onRenameSession, onDeleteSession }: {
  sessions: { id: string; title: string; status: RunStatus; running?: boolean; needsReview?: boolean; fromTask?: boolean; readOnly?: boolean }[];
  selectedSessionId: string | null;
  onSelectSession(id: string): void;
  onRenameSession?(id: string): void;
  onDeleteSession?(id: string): void;
}): JSX.Element | null {
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const target = sessions.find(session => session.id === menu?.id);
  function openMenu(event: MouseEvent<HTMLElement>, id: string): void {
    if (!onRenameSession && !onDeleteSession) return;
    event.preventDefault(); event.stopPropagation();
    triggerRef.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    const boundary = event.currentTarget.closest('[role="dialog"]')?.getBoundingClientRect();
    setMenu({ id, x: Math.min(event.clientX || rect.left, (boundary?.right ?? window.innerWidth) - 184), y: Math.min(event.clientY || rect.bottom, (boundary?.bottom ?? window.innerHeight) - 100) });
  }
  function closeMenu(): void { setMenu(null); triggerRef.current?.focus(); }
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") closeMenu();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") || [])];
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }
    };
    const scroll = () => setMenu(null);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", scroll);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key); window.removeEventListener("scroll", scroll, true); window.removeEventListener("resize", scroll); };
  }, [menu]);
  if (!sessions.length) return null;
  return (
    <><ul className="space-y-0.5">
      {sessions.map(({ id, title, status, running = status === "running", needsReview, fromTask }) => (
        <li key={id} className="group flex min-w-0 items-center">
          <button
            type="button"
            className={cn(
              "flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm focus-visible:outline focus-visible:outline-brand",
              selectedSessionId === id ? "bg-brand-soft text-brand" : "text-foreground/80 hover:bg-control-hover",
              needsReview && "font-bold",
            )}
            aria-current={selectedSessionId === id ? "true" : undefined}
            aria-description={needsReview ? "Ready to review" : running ? "Running" : undefined}
            onClick={() => onSelectSession(id)}
            onContextMenu={event => openMenu(event, id)}
            aria-haspopup={onRenameSession || onDeleteSession ? "menu" : undefined}
            title={`${title || "Session"} · ${status}${needsReview ? " · Ready to review" : ""}${fromTask ? " · Created by a task" : ""}`}
          >
            <span className="relative flex h-3 w-3 shrink-0 items-center justify-center" aria-hidden="true">
              {running ? <span className="absolute inset-0 rounded-full border border-brand/70 motion-safe:animate-spin motion-safe:border-r-transparent" /> : null}
              <span className={cn(
                "h-1.5 w-1.5 rounded-full",
                running || status === "queued" ? "bg-brand" : status === "failed" ? "bg-danger-fg" : "bg-foreground/30",
              )} />
            </span>
            <span className="min-w-0 flex-1 truncate" dir="auto">{title || "Session"}</span>
            {fromTask ? <span className="shrink-0 rounded-full border border-brand/40 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-brand" aria-label="Created by a task">Task</span> : null}
          </button>
          {onRenameSession || onDeleteSession ? <button type="button" aria-label={`Options for ${title || "Session"}`} aria-haspopup="menu" aria-expanded={menu?.id === id} onClick={event => openMenu(event, id)} className="inline-flex h-8 w-7 shrink-0 items-center justify-center rounded-md text-foreground/50 hover:bg-control-hover hover:text-foreground focus-visible:outline focus-visible:outline-brand lg:opacity-0 lg:group-hover:opacity-100 lg:focus:opacity-100"><MoreHorizontal className="h-4 w-4" /></button> : null}
        </li>
      ))}
    </ul>
    {menu && target ? createPortal(<div ref={menuRef} role="menu" aria-label="Session actions" style={{ left: Math.max(8, menu.x), top: Math.max(8, menu.y) }} className="fixed z-[100] w-44 rounded-lg border border-card-border bg-surface-1 p-1 shadow-xl">
      <button type="button" role="menuitem" disabled={target.readOnly} className="flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-left text-sm hover:bg-control-hover disabled:opacity-40 focus-visible:outline focus-visible:outline-brand" onClick={() => { closeMenu(); onRenameSession?.(target.id); }}><Pencil className="h-4 w-4" />Rename</button>
      <button type="button" role="menuitem" disabled={target.readOnly || target.status === "running" || target.status === "queued"} className="flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-left text-sm text-danger-fg hover:bg-control-hover disabled:opacity-40 focus-visible:outline focus-visible:outline-brand" onClick={() => { closeMenu(); onDeleteSession?.(target.id); }}><Trash2 className="h-4 w-4" />Delete</button>
    </div>, triggerRef.current?.closest('[role="dialog"]') || document.body) : null}</>
  );
}
