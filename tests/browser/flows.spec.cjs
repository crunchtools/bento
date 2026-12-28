// The seven everyday flows Scott drives in Bento, as a Playwright suite against a
// seeded bento-test server. Behaviour-neutral and self-contained: each flow
// navigates fresh and discovers ids/rows dynamically, so a re-seed or a reorder of
// the inbox does not break it. Ported from the throwaway flows19.js driver.
const { test, expect } = require("@playwright/test");

test.describe.configure({ mode: "serial" });

const rowCount = (page) => page.locator("li.bento-thread").count();
const rangeText = (page) =>
  page.locator(".bento-listbar__range").innerText().catch(() => "");
// Total conversations from the "start–end of N" range label. Page 1 of a 52-thread
// inbox always shows 50 rows, so archiving refills from page 2 and the row count is
// unchanged; the total is the honest signal that a thread actually left.
async function total(page) {
  const m = /of (\d+)/.exec(await rangeText(page));
  return m ? Number(m[1]) : -1;
}
const hidden = (page, sel) =>
  page.locator(sel).evaluate((e) => e.hasAttribute("hidden")).catch(() => true);

async function openList(page) {
  await page.goto("/static/index.html", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("li.bento-thread", { timeout: 15_000 });
  // Wait for the range label to actually paint a total before any flow reads it;
  // otherwise total() returns -1 and a `t0 - 1` target can never be reached.
  await expect.poll(() => total(page)).toBeGreaterThan(0);
}

test("flow 1: opening a thread shows the detail view", async ({ page }) => {
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  await expect(page.locator('.bento-mtoolbar .bento-back-btn')).toBeVisible();
});

test("flow 2: paging forward, and back from page 2 keeps the page", async ({ page }) => {
  await openList(page);
  const p1 = await rangeText(page);
  await page.click('button[aria-label="Older"]');
  await expect.poll(() => rangeText(page)).not.toBe(p1);
  const p2 = await rangeText(page);
  expect(p2).toMatch(/51/); // page 2 of a 52-thread inbox starts at 51
  await page.locator("li.bento-thread").first().click(); // open a thread on page 2
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  await page.click('.bento-mtoolbar .bento-back-btn');
  await expect.poll(() => rangeText(page)).toBe(p2); // back stays on page 2
});

test("flow 3: Move-to archives a Gmail thread and is present on Slack", async ({ page }) => {
  await openList(page);
  const t0 = await total(page);
  await page.locator("li.bento-thread").first().click(); // open a gmail thread
  const moveBtn = page.locator('button[aria-label="Move to"]');
  await expect(moveBtn).toBeVisible();
  await moveBtn.click();
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  // Move-mode rows are one-click buttons, not label+checkbox rows.
  const moveRow = page.locator(".bento-picker__row--move").first();
  await expect(moveRow).toBeVisible();
  await moveRow.click();
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0 - 1);

  // Slack: open the Slack conversation and confirm Move-to is present there too.
  if (!(await hidden(page, "#detail-view"))) {
    await page.click(".bento-mtoolbar .bento-back-btn");
    await expect.poll(() => hidden(page, "#detail-view")).toBe(true);
  }
  // Match the Slack DM by its own text, not the shared "DM" chip (the Messages DM carries one too).
  const slackRow = page
    .locator("li.bento-thread")
    .filter({ hasText: /Rhenshal|ping on the thing|on it, sending/i })
    .first();
  await expect(slackRow).toBeVisible(); // the Slack DM row must actually exist
  await slackRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  // Confirm it is really the Slack conversation that opened, not a leftover Gmail one.
  await expect(page.locator("#detail-view")).toContainText(/ping on the thing|on it, sending/i);
  const slackMoveBtn = page.locator('button[aria-label="Move to"]');
  await expect(slackMoveBtn).toBeVisible();

  // Actually move the Slack conversation, not just confirm the control exists: pick a
  // destination and confirm the Slack thread leaves the inbox -- the total drops by one
  // and its row is gone from the list.
  const tBeforeSlack = await total(page);
  await slackMoveBtn.click();
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  const slackMoveRow = page.locator(".bento-picker__row--move").first();
  await expect(slackMoveRow).toBeVisible();
  await slackMoveRow.click();
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(tBeforeSlack - 1);
  if (!(await hidden(page, "#detail-view"))) {
    await page.click(".bento-mtoolbar .bento-back-btn");
    await expect.poll(() => hidden(page, "#detail-view")).toBe(true);
  }
  await expect(
    page.locator("li.bento-thread").filter({ hasText: /ping on the thing|on it, sending/i }),
  ).toHaveCount(0);
});

test("flow 4: label picker applies on Apply and discards on Esc", async ({ page }) => {
  await openList(page);
  const acmeRow = () =>
    page.evaluate(() => {
      const row = [...document.querySelectorAll("#picker-list .bento-picker__row")].find((r) =>
        /Acme/.test(r.textContent),
      );
      if (!row) return null;
      const input = row.querySelector("input");
      return input ? { id: input.id, checked: input.checked } : null;
    });

  // Esc cancels first, on a pristine row: open the picker, toggle, Escape, reopen,
  // and confirm nothing was written. (Esc before Apply so there is no server write to
  // settle between them and no re-navigation.)
  await page.locator(".bento-listbar__range").click(); // move focus off any input before the keys
  await page.keyboard.press("j"); // cursor onto a row
  await expect.poll(() => page.locator("li.bento-thread.is-cursor").count()).toBeGreaterThan(0);
  await page.keyboard.press("l"); // open the label picker (deferred/apply mode)
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  const before = await acmeRow();
  expect(before).toBeTruthy();
  const wasChecked = before.checked;
  await page.click("#" + before.id); // flip it
  await page.keyboard.press("Escape");
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(true);
  await page.keyboard.press("l"); // reopen to inspect persisted state
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  const afterEsc = await acmeRow();
  expect(afterEsc && afterEsc.checked).toBe(wasChecked); // Esc discarded the toggle

  // Apply writes: toggle Acme on (if not already) and Apply closes the picker.
  if (afterEsc && !afterEsc.checked) {
    await page.click("#" + afterEsc.id);
  }
  await expect(page.locator(".bento-picker__apply")).toBeVisible();
  await page.click(".bento-picker__apply");
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(true);

  // Apply must persist, not just close the UI. The write refreshes the list (dropping the
  // keyboard cursor), so reload, return to the same row via the same navigation, reopen the
  // picker, and confirm Acme now reads checked -- i.e. the write reached the server.
  await openList(page);
  await page.locator(".bento-listbar__range").click();
  await page.keyboard.press("j");
  await expect.poll(() => page.locator("li.bento-thread.is-cursor").count()).toBeGreaterThan(0);
  await page.keyboard.press("l");
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  await expect
    .poll(async () => {
      const r = await acmeRow();
      return !!(r && r.checked);
    })
    .toBe(true);
});

test("flow 5: Summary / Original toggle flips and keeps the body rendered", async ({ page }) => {
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  const pressed = () => page.locator("#toggle-summary").getAttribute("aria-pressed");
  const bodyText = async () => (await page.locator("#detail-content").innerText()).trim();
  const before = await pressed();
  expect(before).not.toBe("false"); // summary was the default view
  const summaryText = await bodyText();
  expect(summaryText.length).toBeGreaterThan(0);

  // Original must actually swap the body in, not just flip the button: the rendered
  // content has to change from the summary and then change back.
  await page.click("#toggle-original");
  await expect.poll(pressed).toBe("false");
  await expect.poll(bodyText).not.toBe(summaryText);
  expect((await bodyText()).length).toBeGreaterThan(0);

  await page.click("#toggle-summary");
  await expect.poll(pressed).toBe("true");
  await expect.poll(bodyText).toBe(summaryText);
});

test("flow 6: selecting several rows and bulk-archiving removes them", async ({ page }) => {
  await openList(page);
  const t0 = await total(page);
  const cbs = page.locator(".bento-thread__cb");
  expect(await cbs.count()).toBeGreaterThanOrEqual(2);
  await cbs.nth(0).click();
  await cbs.nth(1).click();
  await expect(page.locator(".bento-listbar__selactions")).toHaveClass(/is-shown/);
  await page.click('button[aria-label="Archive selected"]');
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0 - 2);
});

test("flow 7: the detail view opens at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
});

// Helpers for the cross-source presentation flows (a2769). Open a thread by matching text in its row.
async function openThreadMatching(page, re) {
  await openList(page);
  const row = page.locator("li.bento-thread").filter({ hasText: re }).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
}

// Google Messages is read-only, but it is still presented exactly like a Gmail thread: the same
// email-shaped header with a "to …" recipients line (the contact), no participants row above the
// first message, and the same toolbar (Archive/Delete/Move to). The ONE difference is send: a text
// has no bottom reply pills and no per-message Reply. Settings must also name the account "Messages".
test("flow 9: Messages is labelled 'Messages' in Settings and opens email-shaped but read-only", async ({ page }) => {
  await openList(page);

  // Settings → Accounts names the Messages account "Messages".
  await page.locator("#settings-btn").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(false);
  await expect(
    page.locator("#settings-view .bento-account-row__kind-text", { hasText: /^Messages$/ }),
  ).toHaveCount(1);
  // The kind label must not be the old wrong "Gmail" for all three accounts: Gmail, Slack, Messages.
  await expect(page.locator("#settings-view .bento-account-row__kind-text", { hasText: /^Slack$/ }))
    .toHaveCount(1);

  // Open the Messages conversation.
  await openThreadMatching(page, /no worries, see you then|running late|Jordan/i);
  await expect(page.locator("#detail-view")).toContainText(/running late|no worries, see you then/i);

  // Email-shaped, like Gmail: a "to …" header line naming the text's contact (not the fallback "to …"),
  // and NO separate participants row.
  await expect(page.locator("#detail-content .bento-msg__meta .bento-msg__to").first()).toBeVisible();
  await expect(page.locator("#detail-content .bento-msg__to").first()).toHaveText("to Jordan");
  await expect(page.locator("#detail-view .bento-participants")).toHaveCount(0);

  // Read-only: no bottom reply pills and no per-message Reply control.
  await expect(page.locator("#detail-view .bento-replypills")).toHaveCount(0);
  await expect(page.locator('#detail-view [aria-label="Reply"], #detail-view [title="Reply"]'))
    .toHaveCount(0);
  // But the email toolbar is the same: Archive, Delete and Move to all present (Bento applies them).
  await expect(page.locator('#detail-actionrow button[aria-label="Archive"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Delete"]')).toBeVisible();
  await expect(page.locator('button[aria-label="Move to"]')).toBeVisible();
});

// Slack is a sending source: a Slack thread is presented exactly like a Gmail thread AND offers a
// reply (Slack posts it back into the thread). Same email-shaped header with a "to …" line (the DM
// members), no participants row, the same toolbar, plus an "Open in Slack" link. (a2769)
test("flow 11: a Slack thread is email-shaped and offers a reply", async ({ page }) => {
  await openThreadMatching(page, /Rhenshal|ping on the thing|on it, sending/i);
  await expect(page.locator("#detail-view")).toContainText(/ping on the thing|on it, sending/i);

  // Same header shape as Gmail: a "to …" line naming the DM member (not the fallback "to …"), and no
  // separate participants row.
  await expect(page.locator("#detail-content .bento-msg__meta .bento-msg__to").first()).toBeVisible();
  await expect(page.locator("#detail-content .bento-msg__to").first()).toHaveText("to Rhenshal");
  await expect(page.locator("#detail-view .bento-participants")).toHaveCount(0);

  // Slack can send: bottom reply pills (Reply only — no Reply all / Forward) and a per-message Reply.
  await expect(page.locator("#detail-view .bento-replypills")).toHaveCount(1);
  await expect(page.locator("#detail-view .bento-replypills .pf-v6-c-button__text", { hasText: /Reply/ }))
    .toHaveCount(1); // exactly one pill: Reply, not Reply all / Forward
  await expect(page.locator('#detail-view [aria-label="Reply"]').first()).toBeVisible();

  // Clicking Reply opens the Slack reply editor, not a plain email compose: the status line tells Scott
  // the reply posts into his Slack tab, and the email-only To field is hidden. This exercises the new
  // Slack reply path (openEditor → a Slack draft), which did not exist before this change.
  await page.locator('#detail-view [aria-label="Reply"]').first().click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  await expect(page.locator("#editor-status")).toContainText(/Slack/i);
  await expect(page.locator("#editor-to")).toBeHidden(); // no email recipient field for Slack (row hidden)
  await page.keyboard.press("Escape"); // close the editor
  await expect.poll(() => hidden(page, "#editor-view")).toBe(true);

  // Same email toolbar, plus Slack's link out.
  await expect(page.locator('#detail-actionrow button[aria-label="Archive"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Delete"]')).toBeVisible();
  await expect(page.locator('button[aria-label="Move to"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Open in Slack"]')).toHaveCount(1);
});

// The point of a2769: the three sources read as one presentation. Open a Gmail, a Slack and a
// Messages thread and confirm each draws the same header shape (avatar + sender + "to …" line) and
// the same toolbar — only the reply box differs (present for Gmail and Slack, absent for Messages).
test("flow 12: Gmail, Slack and Messages share one email-shaped presentation", async ({ page }) => {
  const openers = [
    { name: "gmail", re: null, canSend: true },
    { name: "slack", re: /Rhenshal|ping on the thing|on it, sending/i, canSend: true },
    { name: "messages", re: /no worries, see you then|running late|Jordan/i, canSend: false },
  ];
  for (const o of openers) {
    if (o.re) {
      await openThreadMatching(page, o.re);
    } else {
      await openList(page);
      await page.locator("li.bento-thread").first().click();
      await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
    }
    // Shared header shape: avatar, sender name and a "to …" line on the newest message.
    const card = page.locator("#detail-content .bento-msg").last();
    await expect(card.locator(".bento-msg__avatar")).toBeVisible();
    await expect(card.locator(".bento-msg__name")).toBeVisible();
    await expect(card.locator(".bento-msg__meta .bento-msg__to")).toContainText(/^to /);
    // Shared toolbar chrome.
    await expect(page.locator(".bento-mtoolbar .bento-back-btn")).toBeVisible();
    await expect(page.locator('#detail-actionrow button[aria-label="Archive"]')).toBeVisible();
    // The only presentation difference: the reply box, by send capability.
    await expect(page.locator("#detail-view .bento-replypills")).toHaveCount(o.canSend ? 1 : 0);
  }
});

// The keyboard shortcuts follow the same capability rule as the buttons (a2769). Reply (r) opens the
// editor where the source can send — Gmail and Slack, not a read-only text. Reply all / Forward (a/f)
// are email-only, so they stay no-ops on any chat thread even though Slack can reply.
test("flow 13: r/a/f shortcuts respect send capability per source", async ({ page }) => {
  // r opens the editor; Escape closes it. Returns once the editor is hidden again.
  async function expectReplyOpens(page) {
    await page.keyboard.press("r");
    await expect.poll(() => hidden(page, "#editor-view"), { timeout: 10_000 }).toBe(false);
    await page.keyboard.press("Escape");
    await expect.poll(() => hidden(page, "#editor-view")).toBe(true);
  }
  // A key that must NOT open the editor: press it, then prove shortcuts are still live by pressing a
  // key that SHOULD act, so a dead handler can't masquerade as a correct no-op.
  async function expectNoOp(page, key, proof) {
    await page.keyboard.press(key);
    await page.waitForTimeout(500); // let a stray openEditor POST land if one were (wrongly) fired
    expect(await hidden(page, "#editor-view")).toBe(true);
    if (proof) await proof();
  }

  // Gmail: r opens a reply.
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  await expectReplyOpens(page);

  // Slack: r opens a reply (Slack can send); a and f stay no-ops (no Slack equivalent). The follow-up
  // r in each proof confirms the handler was live, so a/f genuinely did nothing.
  await openThreadMatching(page, /Rhenshal|ping on the thing|on it, sending/i);
  await expectNoOp(page, "a", () => expectReplyOpens(page));
  await expectNoOp(page, "f", () => expectReplyOpens(page));

  // Messages: r does not open a reply (read-only). Prove the handler is live with `U` (mark unread),
  // which chat supports Bento-locally and leaves the thread open.
  await openThreadMatching(page, /no worries, see you then|running late|Jordan/i);
  await expectNoOp(page, "r", async () => {
    await page.keyboard.press("U");
    await expect.poll(() => hidden(page, "#detail-view")).toBe(false); // still open, editor never shown
    expect(await hidden(page, "#editor-view")).toBe(true);
  });
});

// Move-to is a composite: it labels the thread AND archives it. The label commits at once, but the
// archive rides the undo window, so a dropped archive leaves the thread labelled-but-still-in-inbox
// (the mail bounces back). Guard that the archive is actually POSTed, not just removed from the view.
test("flow 8: Move-to POSTs an archive action, not just a label", async ({ page }) => {
  const actionPosts = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/actions") {
      try { actionPosts.push(JSON.parse(req.postData() || "{}")); } catch (e) { /* ignore */ }
    }
  });
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await page.locator('button[aria-label="Move to"]').click();
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  await page.locator(".bento-picker__row--move").first().click();
  // Wait past the undo window so the held archive commits.
  await expect
    .poll(() => actionPosts.filter((b) => b.action === "archive").length, { timeout: 15_000 })
    .toBeGreaterThan(0);
});

// Regression (a2766): a delete the server could not record (it returns 200 with applied:0 -- e.g. the
// thread was re-keyed by a sync between the optimistic removal and the commit) must NOT look like a
// success. The row is removed optimistically; if the short count is swallowed, the mail silently
// stays gone from the list yet bounces back on the next sync with no warning. Guard that the commit
// surfaces a danger toast and reloads so the conversation comes back.
test("flow 9: a delete the server does not record warns and restores the conversation", async ({ page }) => {
  // Intercept the commit so the server records nothing, as a stale/re-keyed thread id would.
  await page.route("**/api/actions", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ applied: 0, actions: [] }),
    });
  });
  await openList(page);
  const t0 = await total(page);
  // Delete (trash) the first conversation: it leaves the list optimistically.
  await page.locator("li.bento-thread").first().click();
  await page.locator('#detail-actionrow button[aria-label="Delete"]').click();
  await expect.poll(() => total(page), { timeout: 5_000 }).toBe(t0 - 1);
  // Past the undo window the held delete commits; the server records 0, so the app must warn and
  // reload, bringing the conversation back.
  const toast = page.locator("#bento-toast.pf-m-danger, #bento-toast .pf-m-danger");
  await expect(toast).toContainText(/restored/i, { timeout: 15_000 });
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0);
});

// Regression (a2766): the other way a commit can fail -- the server refuses the POST with a 5xx.
// fetch does not reject on an HTTP error status, so without the resp.ok check the refusal is
// swallowed exactly like the applied:0 case. Guard that a refused POST also warns and restores.
test("flow 10: a delete the server refuses (5xx) warns and restores the conversation", async ({ page }) => {
  await page.route("**/api/actions", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "boom" }),
    });
  });
  await openList(page);
  const t0 = await total(page);
  await page.locator("li.bento-thread").first().click();
  await page.locator('#detail-actionrow button[aria-label="Delete"]').click();
  await expect.poll(() => total(page), { timeout: 5_000 }).toBe(t0 - 1);
  // Past the undo window the held delete commits; the server refuses, so the app must warn and reload.
  const toast = page.locator("#bento-toast.pf-m-danger, #bento-toast .pf-m-danger");
  await expect(toast).toContainText(/couldn't apply/i, { timeout: 15_000 });
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0);
});

// Regression: on desktop (>= 48rem) an open thread must scroll. #detail-view is a grid item
// in the 1fr "main" row; without min-height:0 the row grows to the thread's full content
// height and .bento-page's overflow:hidden clips everything past the first screen, so nothing
// scrolls (mobile, where #detail-view is a fixed overlay, was unaffected). The pane must stay
// bounded by the viewport and its content must scroll. Content-height-independent: we force the
// open thread's content taller than the pane so the assertion holds whatever the seed renders.
test("flow 11: an open thread scrolls at desktop width", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);

  const content = page.locator("#detail-view .bento-panel__content");
  await expect(content).toBeVisible();

  // Force the open thread's content past the pane so a bounded pane must scroll.
  await content.evaluate((el) => {
    const spacer = document.createElement("div");
    spacer.style.height = "3000px";
    spacer.dataset.testSpacer = "1";
    el.appendChild(spacer);
  });

  // 1. The detail pane stays within the viewport — it is not grown to its content height.
  const viewportH = page.viewportSize().height;
  const detailH = await page
    .locator("#detail-view")
    .evaluate((e) => e.getBoundingClientRect().height);
  expect(detailH).toBeLessThanOrEqual(viewportH + 1); // +1 for sub-pixel rounding

  // 2. The content overflows the pane and actually scrolls.
  const metrics = await content.evaluate((el) => ({
    scroll: el.scrollHeight,
    client: el.clientHeight,
  }));
  expect(metrics.scroll).toBeGreaterThan(metrics.client);
  await content.evaluate((el) => {
    el.scrollTop = 500;
  });
  await expect.poll(() => content.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});
