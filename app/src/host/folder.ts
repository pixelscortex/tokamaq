import { invoke, isTauri } from "@tauri-apps/api/core";
import type {} from "@tokamaq/sdk/client";

export function installProjectFolderChooser(): void {
  if (!isTauri() || "tokamaqChooseProjectFolder" in window) return;
  const chooseProjectFolder: NonNullable<Window["tokamaqChooseProjectFolder"]> = () =>
    invoke("choose_project_folder");
  Object.defineProperty(window, "tokamaqChooseProjectFolder", { value: chooseProjectFolder });
}
