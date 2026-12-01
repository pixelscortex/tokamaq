import { render } from "@solidjs/web";
import { ClientRouter } from "./router";
import { invoke, isTauri } from "@tauri-apps/api/core";
import "./styles.css";

if (isTauri()) {
  Object.defineProperty(window, "tokamaqChooseProjectFolder", {
    value: () => invoke<string | null>("choose_project_folder"),
  });
}

render(() => <ClientRouter />, document.getElementById("root")!);
