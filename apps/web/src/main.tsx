import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./index.css";
import { App } from "./App";
import { DesktopShell } from "./components/DesktopShell";

const client = new QueryClient();

// Old bookmarks return to the regular chat interface.
if (window.location.hash.startsWith("#/tasks")) {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

function Root(): JSX.Element {
  return <DesktopShell><App /></DesktopShell>;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={client}>
      <Root />
    </QueryClientProvider>
  </React.StrictMode>,
);
