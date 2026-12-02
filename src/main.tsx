import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/golos-text";
import "@fontsource-variable/jetbrains-mono";
import "../tokens.css";
import "../base.css";
import "./styles/page.css";
import { App } from "./App";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
