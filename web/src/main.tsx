import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";
import { PrefsProvider, usePrefs } from "./i18n.tsx";

/**
 * The board only answers whoever has its token. The server prints a link with ?token=…; opening it
 * trades the token for an HttpOnly cookie and takes it out of the address bar and the history.
 */
async function signIn(): Promise<boolean> {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("token");
  if (token) {
    url.searchParams.delete("token");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    await fetch("/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  }
  return (await fetch("/api/session")).ok;
}

function SignedOut({ onRetry }: { onRetry: () => void }) {
  const { t: L } = usePrefs();
  return (
    <div className="signed-out">
      <h1>{L.signedOutTitle}</h1>
      <p>{L.signedOutBody}</p>
      <pre className="mono">npm run board -- url</pre>
      <button type="button" className="btn primary" onClick={onRetry}>
        {L.signedOutRetry}
      </button>
    </div>
  );
}

function Gate() {
  const [state, setState] = useState<"checking" | "in" | "out">("checking");
  const check = () => {
    signIn()
      .then((ok) => setState(ok ? "in" : "out"))
      .catch(() => setState("out"));
  };
  useEffect(check, []);
  if (state === "checking") return null;
  if (state === "out") return <SignedOut onRetry={() => window.location.reload()} />;
  return <App />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PrefsProvider>
      <Gate />
    </PrefsProvider>
  </StrictMode>,
);
