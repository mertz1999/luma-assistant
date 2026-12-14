import { useEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ExternalLink, X } from "lucide-react";
import type { TaskExecution } from "@luma/shared";
import { Button } from "@/components/ui/button";
import { taskSessionUrl } from "@/lib/session-target";

export function TaskSessionPopup({ execution, taskTitle, onClose }: {
  execution: TaskExecution; taskTitle: string; onClose(): void;
}): JSX.Element {
  const sessionId = execution.sessionId || execution.runId!;
  const frame = useRef<HTMLIFrameElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const message = (event: MessageEvent) => {
      if (event.origin === window.location.origin && event.source === frame.current?.contentWindow && event.data?.type === "luma:close-task-session") closeRef.current();
    };
    window.addEventListener("message", message);
    return () => window.removeEventListener("message", message);
  }, []);
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content onCloseAutoFocus={event => event.preventDefault()} className="fixed inset-2 z-[70] flex min-h-0 flex-col overflow-hidden rounded-xl bg-background shadow-xl outline-none sm:inset-6 lg:inset-x-[6vw]">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-card-border px-4 py-3">
            <div className="min-w-0">
              <Dialog.Title className="truncate text-base font-semibold">{taskTitle}</Dialog.Title>
              <Dialog.Description className="text-xs text-foreground/60">Task session · attempt {execution.attempt}</Dialog.Description>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <a href={taskSessionUrl(sessionId, execution.runId, execution.projectId, false)} target="_blank" rel="noopener noreferrer" className="inline-flex h-9 w-9 items-center justify-center rounded-md text-foreground/70 hover:bg-control-hover focus-visible:outline focus-visible:outline-brand" aria-label="Open session in a new tab" title="Open in a new tab"><ExternalLink className="h-4 w-4" /></a>
              <Dialog.Close asChild><Button type="button" variant="ghost" size="sm" aria-label="Close session"><X className="h-4 w-4" /></Button></Dialog.Close>
            </div>
          </div>
          <iframe ref={frame} title={`Session for ${taskTitle}`} src={taskSessionUrl(sessionId, execution.runId, execution.projectId)} className="min-h-0 w-full flex-1 border-0 bg-background" />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
