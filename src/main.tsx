import { createRoot } from "react-dom/client";
import { capturePasswordRecoveryFromLocation } from "./lib/passwordRecoveryBootstrap";
import { captureShareTokenFromLocation } from "./lib/shareTokenBootstrap";
import "./index.css";
import "./racing-polish.css";
import "./apex.css";
import "./apex-full.css";

/* Vite preload error handler — diagnostic logging + controlled single reload */
(() => {
  const VITE_RELOAD_KEY = "3sm:vite-reload-attempted";

  type PreloadDiagnostic = { message?: string; stack?: string; error?: { message?: string; stack?: string } };
  const logVitePreloadError = (event: Event & { detail?: PreloadDiagnostic; payload?: PreloadDiagnostic }) => {
    try {
      const detail =
        event.detail ||
        event.payload ||
        {};
      const error = detail?.error || detail;
      console.error("[3SM vite:preloadError]", {
        message: error?.message || "unknown",
        stack: error?.stack || undefined,
        payload: detail,
        url: window.location.href,
        userAgent: navigator.userAgent,
        timestamp: new Date().toISOString(),
      });
    } catch {
      // Never let logging itself throw
    }
  };

  window.addEventListener("vite:preloadError", (event: Event) => {
    logVitePreloadError(event);

    /* Max 1 automatic refresh per incident — sessionStorage prevents loops */
    if (!sessionStorage.getItem(VITE_RELOAD_KEY)) {
      sessionStorage.setItem(VITE_RELOAD_KEY, "1");
      event.preventDefault();
      window.location.reload();
      return;
    }
    /* Second occurrence within same session: just log, no reload */
  });

  /* Clear reload marker after app successfully starts (no vite:preloadError for 8s) */
  window.addEventListener("load", () => {
    setTimeout(() => {
      sessionStorage.removeItem(VITE_RELOAD_KEY);
    }, 8000);
  });
})();

// Signaal voor de terugvaltekst op /meedoen en /en/join: zolang deze vlag niet
// gezet is, weet de pagina in de HTML-bytes dat de app-bundel nooit is
// uitgevoerd en dat de leesbare terugvaltekst alsnog getoond moet worden.
// Zie scripts/generate-route-html.mjs (fallbackGuard).
declare global {
  interface Window {
    __3smAppStarted?: boolean;
  }
}
window.__3smAppStarted = true;

// The fragment token is captured and stripped before the application module
// graph loads. App (and any future analytics imported there) can never observe
// the bearer token in location.href.
capturePasswordRecoveryFromLocation();
captureShareTokenFromLocation();

const start = async () => {
  const { default: App } = await import("./App.tsx");
  createRoot(document.getElementById("root")!).render(<App />);
};

void start();