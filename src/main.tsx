import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { RelayEffectOverlay } from "./components/RelayEffectOverlay";
import "./styles.css";

const isRelayEffectWindow =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("window") === "relay-effect";

if (isRelayEffectWindow) {
  document.documentElement.classList.add("wr-overlay-window");
  document.body.classList.add("wr-overlay-window");
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isRelayEffectWindow ? <RelayEffectOverlay mode="standalone" /> : <App />}
  </React.StrictMode>
);
