import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./index.css";

const platform = window.hewr?.platform;
if (platform) document.documentElement.classList.add(platform === "darwin" ? "mac" : "win");

createRoot(document.getElementById("root")!).render(<App />);
