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
function Root(): JSX.Element {
  const [isTasks, setIsTasks] = useState(() => window.location.hash.startsWith("#/tasks"));
  useEffect(() => {
    const onHash = () => setIsTasks(window.location.hash.startsWith("#/tasks"));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return isTasks ? <TaskSystemApp /> : <DesktopShell><App /></DesktopShell>;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={client}>
      <Root />
    </QueryClientProvider>
  </React.StrictMode>,
);
