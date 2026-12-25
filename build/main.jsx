// Entry point for the deployed site (see build.mjs). App.jsx itself stays a single self-contained
// file so it can still be pasted into a Claude Artifact or loaded by index.html's dev loader.
import React from "react";
import { createRoot } from "react-dom/client";
import App from "../App.jsx";

createRoot(document.getElementById("root")).render(<App />);
