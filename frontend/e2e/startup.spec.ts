/**
 * The first page load against a backend that isn't answering yet.
 *
 * Cloud Run scales the backend to zero when idle, so the first visit after a
 * quiet spell meets a cold start. The app asked for its capabilities once; if
 * that one request failed, the API key row (and everything else waiting on
 * them) stayed hidden for the rest of the visit.
 */
import { expect, test } from "@playwright/test";
import { fakeBackend, reply } from "./helpers";

test("the API key row appears once a cold-starting backend answers", async ({ page }) => {
  await fakeBackend(page, { reply: reply("Hi."), healthFailures: 2 });
  await page.goto("/chat");
  await expect(page.getByRole("button", { name: /API key/ })).toBeVisible({ timeout: 20_000 });
});
