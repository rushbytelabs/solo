import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { installInfraServices } from "./lib/infraServices";
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "./styles.css";
import "./shell.css";
import "./polish.css";
// Graphite layout skin; keep last so its overrides win the cascade.
import "./solo.css";

// Terminal + task views consume `window.SoloServices`; back it with the
// server's workspace infrastructure API before the first render.
installInfraServices();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
