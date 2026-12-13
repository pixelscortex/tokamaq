import { expect, test } from "@playwright/test";

test("Database viewer opens from Settings, loads real tables & rows, inspects records, filters, and shows schema with no bottom host footer", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "New thread title" })).toBeVisible();

  // Create a thread in the fixture plugin so the `threads` table has a real row to inspect.
  const title = `E2E database check ${crypto.randomUUID().slice(0, 6)}`;
  await page.getByRole("textbox", { name: "New thread title" }).fill(title);
  await page.getByRole("button", { name: "New fixture thread" }).click();
  await expect(page.getByRole("listbox", { name: "Fixture threads" })).toContainText(title);

  // Bottom host footer strip must NOT be visible on ordinary pages.
  await expect(page.getByRole("status", { name: "Connection status" })).toHaveCount(0);
  const footerHidden = await page.locator("main + footer").evaluate((el) => (el as HTMLElement).hidden);
  expect(footerHidden).toBe(true);

  // Open Settings popover and click Database.
  await page.getByRole("button", { name: "Settings" }).click();
  const dbMenuItem = page.getByRole("menuitem", { name: "Database" });
  await expect(dbMenuItem).toBeVisible();
  await dbMenuItem.click();
  await expect(page).toHaveURL(/\/settings\/database$/);

  // Tab title must be "Database" (never inherited from a previous plugin view).
  const openTabs = page.getByRole("navigation", { name: "Open pages" });
  await expect(openTabs.getByText("Database", { exact: true })).toBeVisible();

  // Database viewer loads real Host + fixture plugin tables (must never hang on "Loading tables...").
  const sidebar = page.getByRole("complementary", { name: "Database tables" });
  await expect(sidebar.getByText("Loading tables…")).toBeHidden();
  await expect(sidebar.getByRole("link", { name: /members/ })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: /devices/ })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: /threads/ })).toBeVisible();

  // Click `threads` in the sidebar and verify the newly created row renders!
  await sidebar.getByRole("link", { name: /threads/ }).click();
  const stage = page.getByRole("region", { name: "Database" });
  await expect(stage.getByText(title)).toBeVisible();

  // Open Host / members and inspect the owner row.
  await sidebar.getByRole("link", { name: /members/ }).click();
  await expect(stage.getByRole("heading", { name: /Host\s*\/\s*members/ })).toBeVisible();
  await expect(stage.getByText("Read-only")).toBeVisible();

  // Click the first row in the grid to open the Record Inspector.
  const firstRow = stage.locator("tbody tr").first();
  await expect(firstRow).toBeVisible();
  await firstRow.click();

  const inspector = page.getByRole("complementary", { name: "Record inspector" });
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole("tab", { name: "Fields" })).toBeVisible();
  await expect(inspector.getByRole("tab", { name: "Raw JSON" })).toBeVisible();

  // Switch inspector to Raw JSON and verify zero credential fields exist.
  await inspector.getByRole("tab", { name: "Raw JSON" }).click();
  const rawJson = await inspector.locator("pre").textContent();
  expect(rawJson).toContain('"role": "owner"');
  expect(rawJson).not.toContain("token_hash");
  expect(rawJson).not.toContain("tokenHash");

  // Close inspector, test a no-match filter, then clear it.
  await inspector.getByRole("button", { name: "Close inspector" }).click();
  await expect(inspector).toBeHidden();

  await stage.getByRole("button", { name: "Filter" }).click();
  const form = stage.getByRole("form", { name: "Filter rows" });
  await form.getByLabel("Value").fill("__no_such_value__");
  await form.getByRole("button", { name: "Apply" }).click();
  await expect(stage.getByText("No rows match this filter")).toBeVisible();
  await stage.getByRole("button", { name: "Clear filter" }).last().click();
  await expect(stage.locator("tbody tr").first()).toBeVisible();

  // Switch to Schema & Indexes view and verify declared fields appear.
  await stage.getByRole("tab", { name: "Schema & Indexes" }).click();
  await expect(stage.getByText("Validator")).toBeVisible();
  await expect(stage.getByText("v.string()").first()).toBeVisible();

  // Ensure shell footer stays hidden on Database view too.
  expect(await page.locator("main + footer").evaluate((el) => (el as HTMLElement).hidden)).toBe(true);
});
