import { invoke, isTauri } from "@tauri-apps/api/core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installProjectFolderChooser } from "../src/host/folder";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));

beforeEach(() => {
  vi.stubGlobal("window", {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("the desktop folder operation returns the selected path", async () => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockResolvedValue("/home/member/project");

  installProjectFolderChooser();

  expect(await window.tokamaqChooseProjectFolder?.()).toBe("/home/member/project");
  expect(invoke).toHaveBeenCalledWith("choose_project_folder");
});

test("the desktop folder operation returns null on cancel", async () => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockResolvedValue(null);

  installProjectFolderChooser();

  expect(await window.tokamaqChooseProjectFolder?.()).toBeNull();
});

test("installing the desktop folder operation twice keeps the original operation", () => {
  vi.mocked(isTauri).mockReturnValue(true);
  installProjectFolderChooser();
  const original = window.tokamaqChooseProjectFolder;

  expect(installProjectFolderChooser).not.toThrow();
  expect(window.tokamaqChooseProjectFolder).toBe(original);
});

test("a plugin in the browser sees no folder operation", () => {
  vi.mocked(isTauri).mockReturnValue(false);

  installProjectFolderChooser();

  expect(window.tokamaqChooseProjectFolder).toBeUndefined();
  expect("tokamaqChooseProjectFolder" in window).toBe(false);
});
