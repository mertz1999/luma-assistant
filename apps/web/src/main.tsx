import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./index.css";
import { App } from "./App";
import { DesktopShell } from "./components/DesktopShell";
import { TaskSystemApp } from "./tasks/TaskSystemApp";

const client = new QueryClient();

// The Task System lives at #/tasks as a self-contained surface (same app, design tokens, API
// client and SSE stream) so it is reachable without destabilising the main workspace UI.
// A small fixed launcher shown on the main workspace so the Task System is one click away
// (keeping the authenticated session). Rendered here rather than inside the 308 KB App.tsx.
function TasksLauncher(): JSX.Element {
  return (
    <button
      type="button"
      title="Open the autonomous Task System"
      onClick={() => { window.location.hash = "#/tasks"; }}
      style={{
        position: "fixed", right: "16px", bottom: "16px", zIndex: 60,
        display: "inline-flex", alignItems: "center", gap: "6px",
        height: "36px", padding: "0 14px", borderRadius: "9999px",
        background: "rgb(var(--color-brand))", color: "#fff", border: "none",
        font: "500 13px/1 Inter, system-ui, sans-serif", cursor: "pointer",
        boxShadow: "0 6px 20px rgba(14,35,49,0.25)",
      }}
    >
      <span aria-hidden>◫</span> Tasks
    </button>
  );
}

function Root(): JSX.Element {
  const [isTasks, setIsTasks] = useState(() => window.location.hash.startsWith("#/tasks"));
  useEffect(() => {
    const onHash = () => setIsTasks(window.location.hash.startsWith("#/tasks"));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (isTasks) return <TaskSystemApp />;
  return (
    <>
      <DesktopShell><App /></DesktopShell>
      <TasksLauncher />
    </>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={client}>
      <Root />
    </QueryClientProvider>
  </React.StrictMode>,
);
