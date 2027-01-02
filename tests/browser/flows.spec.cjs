// The seven everyday flows Scott drives in Bento, as a Playwright suite against a
// seeded bento-test server. Behaviour-neutral and self-contained: each flow
// navigates fresh and discovers ids/rows dynamically, so a re-seed or a reorder of
// the inbox does not break it. Ported from the throwaway flows19.js driver.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

test.describe.configure({ mode: "serial" });

// The race behind the intermittent failures: delta sync (cache.js) re-renders the WHOLE OPEN THREAD
// whenever its /api/sync response carries a fresh `details` entry for it -- and opening a Gmail thread
// fires exactly such a change (the "read" mark), so the very next sync echoes the open thread back. On
// a loaded fleet host that response lands mid-interaction and rebuilds the pane out from under a flow:
// the open tab resets to the default (flow 5), the expanded card collapses (flow 16), and a
// just-injected node -- the scroll spacer -- vanishes (flow 11 scroll). That is what made those three
// flows pass alone yet fail under parallel load.
//
// `stabilizeOpenThread` strips only `details` from each sync (the open-thread repaint trigger), leaving
// the real `threads`/tombstones so the list still freshens. Call it ONLY in the flows that drive an
// open thread: it is intentionally NOT global, because the pass-through fetch races the other flows'
// own writes under load (e.g. the label picker's apply-then-reload-and-reread), and those flows don't
// touch the open pane so they don't need it. Delta sync has its own unit tests under tests/js.
async function stabilizeOpenThread(page) {
  await page.route("**/api/sync**", async (route) => {
    try {
      const resp = await route.fetch();
      const data = await resp.json();
      data.details = [];
      // Fresh JSON body so Content-Length matches the edited payload (reusing the upstream headers
      // would leave a stale Content-Length and corrupt the response).
      await route.fulfill({ status: resp.status(), contentType: "application/json", body: JSON.stringify(data) });
    } catch (e) {
      await route.continue(); // network hiccup / non-JSON: let the app see the real thing
    }
  });
}

// The shell caches the service worker owns, newest-first order unimportant. Used by the offline
// flows to prove a cache exists after install and that a deploy swaps it for a fresh one.
const shellCaches = (page) =>
  page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith("bento-shell-")));

// Resolve once the worker is active AND controlling this page: only then is the shell precached and
// a subsequent navigation can be served from cache.
async function waitForControllingWorker(page) {
  await page.waitForFunction(
    async () => {
      if (!("serviceWorker" in navigator)) return false;
      const reg = await navigator.serviceWorker.ready;
      return !!(reg && reg.active && navigator.serviceWorker.controller);
    },
    null,
    { timeout: 30_000 },
  );
}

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
  // On a RELOAD the app paints the last inbox from the device cache first, then refreshes it from the
  // authoritative GET /api/threads. Waiting only for a row to appear can therefore return on the stale
  // cached paint -- so a flow that then reads freshly-written state (e.g. the label picker reopening to
  // confirm an applied label) races the refresh and, on a loaded host, loses. Wait for the list fetch
  // itself to land so every flow drives the authoritative list. Armed before navigating, and only a request
  // made once the new page is in place counts: the page being left may still be asking for, or hearing back
  // about, a list of its own (a3006). A cold start and every reload both fire this GET, so the wait is
  // NOT swallowed -- if the refresh never lands the flow must fail loudly, not proceed on a stale paint.
  let arrived = false;
  const onNavigated = (frame) => { if (frame === page.mainFrame()) arrived = true; };
  page.on("framenavigated", onNavigated);
  const listAsked = page.waitForRequest(
    (r) => arrived && new URL(r.url()).pathname === "/api/threads" && r.method() === "GET",
    { timeout: 30_000 },
  );
  await page.goto("/static/index.html", { waitUntil: "domcontentloaded" });
  const listLoaded = await (await listAsked).response();
  page.off("framenavigated", onNavigated);
  expect(listLoaded, "the new page's list request was answered").not.toBeNull();
  // Auto-waiting assertion (inherits the config's generous expect timeout) rather than a tighter
  // fixed waitForSelector: the inbox's first paint waits on the server, which is slower on a loaded
  // fleet host, so a shorter hard deadline here was a flake source.
  await expect(page.locator("li.bento-thread").first()).toBeVisible();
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

test.describe("held sidebar", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route
  test("flow 1c: a reloaded conversation opens without waiting for the sidebar", async ({ page }) => {
    await openList(page);
    await page.locator("li.bento-thread").first().click();
    await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
    const title = await page.locator("#detail-title").innerText();
    // The folder counts are held back until the end: the thread in the address must not need them.
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route("**/api/folders", async (route) => { await held; await route.continue(); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
    await expect(page.locator("#detail-title")).toHaveText(title);
    const sidebar = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/folders");
    release();
    await sidebar;
  });
});

test("flow 1b: dark mode recolors the email body in the sandboxed frame, light mode does not", async ({ page }) => {
  await openList(page);
  // Start in light mode: the parent must NOT carry the PatternFly dark class.
  await page.emulateMedia({ colorScheme: "light" });
  await page.evaluate(() => document.documentElement.classList.remove("pf-v6-theme-dark"));

  // Open the seeded HTML newsletter (top of page 1) and show the Original (HTML) body.
  const row = page.locator("li.bento-thread").filter({ hasText: /sample HTML newsletter/i }).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  await page.click("#toggle-original");
  const frame = page.locator("iframe.bento-message__frame");
  await expect(frame).toBeVisible();
  const sandbox = await frame.getAttribute("sandbox");
  expect(sandbox).toContain("allow-same-origin"); // same-origin, but NEVER allow-scripts

  // Light mode: the srcdoc carries the CSP image gate and no dark recoloring.
  const lightDoc = await frame.getAttribute("srcdoc");
  expect(lightDoc).toContain("default-src 'none'");
  expect(lightDoc).toContain("script-src 'none'");
  expect(lightDoc).not.toContain("allow-scripts");
  expect(lightDoc).not.toContain("invert(1)");
  expect(lightDoc).not.toContain("color-scheme:dark");

  // Switch the parent to dark and force the body to re-render (dark is read at render time).
  // Re-clicking Original re-renders unconditionally via setViewMode (Summary can be AI-disabled).
  await page.evaluate(() => document.documentElement.classList.add("pf-v6-theme-dark"));
  await page.click("#toggle-original");
  await expect(frame).toBeVisible();
  const darkDoc = await frame.getAttribute("srcdoc");
  // Dark recoloring is present: whole-document invert, re-invert of image-only carriers.
  expect(darkDoc).toContain("color-scheme:dark");
  expect(darkDoc).toContain("filter:invert(1) hue-rotate(180deg)");
  expect(darkDoc).toContain("img,picture,video,svg image{filter:invert(1) hue-rotate(180deg);}");
  // The image/background re-invert must NOT flip whole background-image elements (that would
  // un-invert their text): no [background] / background-image selector in the re-invert rule.
  expect(darkDoc).not.toContain("[background]");
  expect(darkDoc).not.toContain("[style*=\"background-image\"]");
  // The CSP image gate and the script-free sandbox are unchanged by dark mode.
  expect(darkDoc).toContain("default-src 'none'");
  expect(darkDoc).toContain("script-src 'none'");
  expect(darkDoc).not.toContain("allow-scripts");
  expect(await frame.getAttribute("sandbox")).toBe(sandbox);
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
  const moveBtn = page.locator('#detail-actionrow button[aria-label="Move to"]');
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
    .filter({ hasText: /Jparrish|ping on the thing|on it, sending/i })
    .first();
  await expect(slackRow).toBeVisible(); // the Slack DM row must actually exist
  await slackRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  // Confirm it is really the Slack conversation that opened, not a leftover Gmail one.
  await expect(page.locator("#detail-view")).toContainText(/ping on the thing|on it, sending/i);
  const slackMoveBtn = page.locator('#detail-actionrow button[aria-label="Move to"]');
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
  const moved = page.locator("li.bento-thread").filter({ hasText: /ping on the thing|on it, sending/i });
  await expect(moved).toHaveCount(0);

  // Undo brings it back and takes the label off again, on the server too. The restore is now ONE batched
  // request to /api/threads/labels carrying each conversation's change (a3051), not a POST per thread.
  const unlabelled = page.waitForResponse((r) => /\/api\/threads\/labels$/.test(new URL(r.url()).pathname)
    && (r.request().postDataJSON().threads || []).some((t) => /^slack/.test(t.thread_id) && t.remove.length > 0));
  await page.locator("#bento-toast").getByText("Undo").click();
  expect((await unlabelled).status()).toBe(200);
  await openList(page);
  await expect(moved).toHaveCount(1);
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
  const willWrite = !!(afterEsc && !afterEsc.checked);
  if (willWrite) {
    await page.click("#" + afterEsc.id);
  }
  await expect(page.locator(".bento-picker__apply")).toBeVisible();
  // Apply is optimistic and fire-and-forget (app-picker.js applyPickerChanges, a2853): the picker
  // closes at once and the label write lands on the server in the background. Wait for that write
  // BEFORE reloading -- otherwise the reload's authoritative GET /api/threads can be served before
  // the label is stored, and the reopened picker reads Acme unchecked (the ~1-in-15 flake, seen
  // under a loaded host's write latency). flow 3 and flow 4b wait on their own writes the same way.
  // Only a real toggle produces a write: an already-checked Acme makes Apply a no-op (no POST).
  const written = willWrite
    ? page.waitForResponse(
        (r) => /\/api\/threads\/.*\/labels$/.test(new URL(r.url()).pathname)
          && r.request().method() === "POST",
      )
    : null;
  await page.click(".bento-picker__apply");
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(true);
  if (written) expect((await written).status()).toBe(200);

  // Apply must persist, not just close the UI. The write refreshes the list (dropping the
  // keyboard cursor), so reload, return to the same row via the same navigation, reopen the
  // picker, and confirm Acme now reads checked -- i.e. the write reached the server.
  await openList(page);
  // The reload repaints from the device cache (stored BEFORE the apply, so Acme-off) and only then
  // re-renders from the authoritative GET /api/threads. The picker snapshots a row's labels when it
  // opens and never re-reads them (app-picker.js openLabelPickerForThreadRow), so a picker opened
  // during the stale window stays unchecked and the poll below can never flip. Wait for the real
  // render event -- the Acme chip on the top row, which is present only after the authoritative
  // paint -- before reopening the picker. "Acme" appears in a row only as that chip (the seed gives
  // no thread that text), so this cannot be satisfied by the stale paint.
  await expect(page.locator("li.bento-thread").first()).toContainText("Acme");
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

test("flow 4b: labelling from search results keeps the search, and the inbox is read on leaving it; from the inbox it reloads the list", async ({ page }) => {
  await openList(page);
  const lists = []; // each list the page asks for: the search's words, or null for the inbox
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/api/threads" && r.method() === "GET") lists.push(url.searchParams.get("q"));
  });
  const applyLabel = async () => {
    await page.locator(".bento-listbar__range").click(); // move focus off the search box before the keys
    await page.keyboard.press("j");
    await expect.poll(() => page.locator("li.bento-thread.is-cursor").count()).toBeGreaterThan(0);
    await page.keyboard.press("l");
    await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
    await page.locator("#picker-list .bento-picker__row", { hasText: "Acme" }).locator("input").click();
    // The picker's close refreshes the label counts either way: once those are back, the list was asked for or not.
    const counts = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/labels");
    await page.click(".bento-picker__apply");
    await counts;
    await expect.poll(() => hidden(page, "#label-picker-view")).toBe(true);
  };

  await page.fill("#search-input", "body text");
  await page.press("#search-input", "Enter");
  await expect.poll(() => lists).toEqual(["body text"]);
  await expect(page.locator("li.bento-thread").first()).toBeVisible();
  const found = await rowCount(page);
  await applyLabel();
  expect(lists).toEqual(["body text"]);
  expect(await rowCount(page)).toBe(found);

  // A change feed says the label moved, which the inbox behind the search doesn't show: leaving reads it, once (a3031).
  await expect.poll(async () => {
    await page.evaluate(() => bentoCache.syncNow(onCacheDelta));
    return page.evaluate(() => listReloading);
  }).toBe(true);
  expect(lists).toEqual(["body text"]);
  await page.fill("#search-input", ""); // leaves the search
  await expect.poll(() => lists).toEqual(["body text", null]);
  await expect.poll(() => page.evaluate(() => listReloading)).toBe(false);
  await expect.poll(() => total(page)).toBeGreaterThan(0);
  await applyLabel();
  await expect.poll(() => lists).toEqual(["body text", null, null]);
});

test("flow 5: Summary / Original toggle flips and keeps the body rendered", async ({ page }) => {
  await stabilizeOpenThread(page); // keep a background sync from re-rendering the open thread mid-toggle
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

test("flow 6: selecting several rows and bulk-archiving removes them, and one Undo brings them back", async ({ page }) => {
  await openList(page);
  const t0 = await total(page);
  const cbs = page.locator(".bento-thread__cb");
  expect(await cbs.count()).toBeGreaterThanOrEqual(2);
  await cbs.nth(0).click();
  await cbs.nth(1).click();
  await expect(page.locator(".bento-listbar__selactions")).toHaveClass(/is-shown/);
  await page.click('.bento-listbar__selactions button[aria-label="Archive"]');
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0 - 2);
  const undone = page.waitForResponse((r) => r.url().endsWith("/api/actions/undo"));
  await page.locator("#bento-toast").getByText("Undo").click();
  expect((await (await undone).json()).undone.length).toBe(2);
  await openList(page);
  expect(await total(page)).toBe(t0);
});

// WCAG contrast of each visible piece of an element, against the background actually painted behind it
// (every ancestor's background, composited). Returns [{ what, ratio }].
const contrastOf = (locator, pieces) =>
  locator.evaluate((root, selector) => {
    const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 })
      .getContext("2d", { willReadFrequently: true });
    const paint = (colors) => {
      ctx.clearRect(0, 0, 1, 1);
      for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
      return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    };
    const luminance = (rgb) => {
      const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    return Array.from(root.querySelectorAll(selector)).filter((p) => p.getClientRects().length).map((p) => {
      const behind = ["#fff"];
      const layers = [];
      for (let n = p; n; n = n.parentElement) layers.unshift(getComputedStyle(n).backgroundColor);
      behind.push(...layers);
      const [hi, lo] = [luminance(paint([...behind, getComputedStyle(p).color])), luminance(paint(behind))]
        .sort((a, b) => b - a);
      return { what: p.getAttribute("class"), ratio: (hi + 0.05) / (lo + 0.05) };
    });
  }, pieces);
const rowContrast = (row) => contrastOf(row,
  ".bento-thread__names, .bento-thread__count, .bento-thread__subject, .bento-thread__sep, " +
  ".bento-thread__snippet, .bento-thread__actions .bento-rowaction svg");

for (const theme of ["light", "dark"]) {
  test(`flow 6c: a ticked row under the pointer is readable in ${theme} mode`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("bento-theme", t), theme);
    await openList(page);
    expect(await page.evaluate(() => document.documentElement.classList.contains("pf-v6-theme-dark")))
      .toBe(theme === "dark");
    for (const state of ["is-unread", "is-read"]) {
      const row = page.locator(`li.bento-thread.${state}`).first();
      const plain = await row.evaluate((li) => getComputedStyle(li).backgroundColor);
      await row.locator(".bento-thread__cb").click();
      // A background sync can redraw the list, and a fresh row is not :hover until the pointer moves:
      // point at whichever row is on screen now, and retry until one measurement is of a ticked, hovered row.
      let parts;
      await expect(async () => {
        await row.hover();
        parts = await rowContrast(row);
        expect(parts.map((p) => p.what)).toEqual(expect.arrayContaining(
          ["bento-thread__names", "bento-thread__subject", "bento-svg"].map((c) => expect.stringContaining(c))));
        const now = await row.evaluate((li) => ({
          tickedAndHovered: li.matches(".is-selected:hover"), background: getComputedStyle(li).backgroundColor,
        }));
        expect(now.tickedAndHovered).toBe(true);
        expect(now.background, "a ticked row looks different from an unticked one").not.toBe(plain);
      }).toPass({ timeout: 20_000 });
      expect(parts.filter((p) => p.ratio < 4.5), `${state} row, below WCAG AA`).toEqual([]);
    }
  });
}

// No script draws the summary strip today, only the stylesheet knows it, so the test puts one in the
// reading pane itself: this checks the strip's colours, not that the strip appears.
for (const theme of ["light", "dark"]) {
  test(`flow 6d: the AI summary strip is readable in ${theme} mode`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("bento-theme", t), theme);
    await openList(page);
    expect(await page.evaluate(() => document.documentElement.classList.contains("pf-v6-theme-dark")))
      .toBe(theme === "dark");
    await page.locator("li.bento-thread").first().click();
    await expect(page.locator(".bento-panel__subject").first()).toBeVisible();
    await page.locator(".bento-panel__subject").first().evaluate((subject) => {
      const strip = Object.assign(document.createElement("div"), { className: "bento-summary-strip" });
      const toggle = Object.assign(document.createElement("button"),
        { className: "bento-summary-strip__toggle", textContent: "\u25be" });
      toggle.setAttribute("aria-expanded", "true");
      strip.append(toggle, Object.assign(document.createElement("p"),
        { className: "bento-panel__summary", textContent: "A one-line summary." }));
      subject.after(strip);
    });
    const parts = await contrastOf(page.locator(".bento-summary-strip"),
      ".bento-summary-strip__toggle, .bento-panel__summary");
    expect(parts.map((p) => p.what)).toEqual(["bento-summary-strip__toggle", "bento-panel__summary"]);
    expect(parts.filter((p) => p.ratio < 4.5), "below WCAG AA").toEqual([]);
  });
}

test("flow 6b: the list's More button is greyed and says why", async ({ page }) => {
  await openList(page);
  const more = page.locator(".bento-listbar__left").getByRole("button", { name: /^More/ });
  await expect(more).toBeDisabled();
  await expect(more).toHaveAttribute("title", /no other actions/);
});

test("flow 7: the detail view opens at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
});

// A toast keeps its box after it fades. At phone width that box sat over the reply buttons and took their taps.
test("flow 7b: a toast that has faded takes no taps, and a showing one still does", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openList(page);
  await page.evaluate(() => showToast("Archived 1 conversation"));
  const alert = page.locator("#bento-toast .pf-v6-c-alert");
  await expect(alert).toHaveCSS("pointer-events", "auto");
  const gap = await alert.evaluate((a) => window.innerHeight - a.getBoundingClientRect().bottom);
  expect(gap).toBeGreaterThanOrEqual(56); // clear of the reply buttons at the bottom edge
  await page.evaluate(() => document.getElementById("bento-toast").classList.remove("is-shown"));
  await expect(alert).toHaveCSS("pointer-events", "none");
});

// Helpers for the cross-source presentation flows (a2769). Open a thread by matching text in its row.
async function openThreadMatching(page, re) {
  await openList(page);
  const row = page.locator("li.bento-thread").filter({ hasText: re }).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
}

// Google Messages is presented like a Gmail thread -- email-shaped header, no participants row above the first
// message, the same toolbar (Archive/Delete/Move to) -- with two differences: send (a text has a message box
// instead of the bottom reply pills) and the recipients line (a text drops the email-style "to …" line, which on
// a text just reads "to me"; a2807). Settings must also name the account "Messages".
test("flow 9: Messages is labelled 'Messages' in Settings and opens email-shaped with a text box", async ({ page }) => {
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
  // Opening it marked it read, through the action that Google Messages mirrors.
  const jordan = new URL(page.url()).hash.replace("#thread/", "").split("&")[0];
  expect(decodeURIComponent(jordan)).toMatch(/^messages:/);
  await expect.poll(() => page.evaluate((tid) => fetch("/api/threads?limit=200").then((r) => r.json())
    .then((d) => d.threads.find((t) => t.thread_id === tid).unread), decodeURIComponent(jordan))).toBeFalsy();

  // Email-shaped, like Gmail, but a text drops the "to …" recipients line (on a text it just reads
  // "to me"; a2807) and, like every thread, has NO separate participants row.
  await expect(page.locator("#detail-content .bento-msg__to")).toHaveCount(0);
  await expect(page.locator("#detail-view .bento-participants")).toHaveCount(0);

  // No email reply pills; each text has its own Reply and React, and the box is under the conversation.
  await expect(page.locator("#detail-view .bento-replypills")).toHaveCount(0);
  await expect(page.locator('#detail-view .bento-msg [aria-label="Reply"]')).toHaveCount(2);
  await expect(page.locator('#detail-view .bento-msg [aria-label="React"]')).toHaveCount(2);
  // The email toolbar is the same: Archive, Delete and Move to all present (Bento applies them).
  await expect(page.locator('#detail-actionrow button[aria-label="Archive"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Delete"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Move to"]')).toBeVisible();
});

// a2863 (Scott's call): Settings is ONE Accounts list, each account a self-contained box carrying its own
// live health — signed in, tab state, last sync — with the nudge controls. The old standalone Connectors
// and Source health sections are gone, and the per-account dialog shows the SAME status at the top.
test("flow 9c: each account box shows its live health; Connectors/Source health sections are gone", async ({ page }) => {
  await openList(page);
  await page.locator("#settings-btn").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(false);

  // The two standalone sections are gone: no fieldset legend names them anymore.
  await expect(page.locator("#settings-view legend", { hasText: /^Connectors$/ })).toHaveCount(0);
  await expect(page.locator("#settings-view legend", { hasText: /^Source health$/ })).toHaveCount(0);

  // The Gmail account's own box carries its live status (seeded: signed in, tab awake, a recent sync).
  const gmailRow = page
    .locator("#settings-view .bento-account-row")
    .filter({ has: page.locator(".bento-account-row__title", { hasText: /^Test$/ }) });
  await expect(gmailRow.locator(".bento-account-health")).toContainText("Working");
  await expect(gmailRow.locator(".bento-account-health")).toContainText("last synced");
  await expect(gmailRow.locator(".bento-account-health")).not.toContainText("never");
  // A healthy account shows no problem button -- just the quiet "Sync now"; the old five-button row is gone.
  await expect(gmailRow.locator('.bento-account-health__controls button', { hasText: /^Sync now$/ })).toHaveCount(1);
  await expect(gmailRow.locator('.bento-account-health__controls button', { hasText: /^Read now$/ })).toHaveCount(0);

  // The dialog shows the SAME status at the top, under a "Status" legend.
  await gmailRow.locator(".bento-account-row__open").click();
  await expect.poll(() => hidden(page, "#account-detail-view")).toBe(false);
  await expect(page.locator("#account-detail-form legend", { hasText: /^Status$/ })).toHaveCount(1);
  await expect(page.locator("#account-detail-form .bento-account-health")).toContainText("Working");
  await page.locator("#account-detail-back").click();
  await expect.poll(() => hidden(page, "#account-detail-view")).toBe(true);
  await page.locator("#settings-back").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(true);
});

// a2849 S10/D3: a new message to Google Messages now goes through a recipient picker (requires_picker), so
// the Messages account is a selectable From -- no longer greyed "read-only" -- and choosing it turns To into a
// picker over known conversations. The old "read-only, can't send" greying is gone.
test("flow 9b: Compose offers the Messages account and opens its recipient picker", async ({ page }) => {
  await openList(page);
  await page.locator("#compose-btn").click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  // No From option is greyed "read-only": a text can now be sent into a known conversation via the picker.
  await expect(page.locator("#editor-from option", { hasText: /read-only, can't send/i })).toHaveCount(0);
  const messagesOpt = page.locator('#editor-from option[value="messages"]');
  await expect(messagesOpt).toHaveCount(1);
  await expect(messagesOpt).toBeEnabled(); // selectable, not greyed
  // Choosing it switches the editor to a picker compose: the To field is a picker (not hidden), and the
  // status tells Scott to pick a conversation.
  await page.locator("#editor-from").selectOption("messages");
  await expect(page.locator("#editor-to")).toBeVisible();
  // The To field is wired to the known-conversations datalist and prompts for a pick (the status line is
  // transient -- the autosave overwrites it with "Saved" -- so assert the stable placeholder instead).
  await expect(page.locator("#editor-to")).toHaveAttribute("list", "editor-to-list");
  await expect(page.locator("#editor-to")).toHaveAttribute("placeholder", /pick a conversation/i);
});

// a2911: on his phone Send stayed grey with no reason, since a phone shows no tooltip; and a typed number was refused.
test("flow 9d: at phone width Compose says why Send is off, and takes a typed phone number", async ({ page }) => {
  page.setDefaultTimeout(15_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openList(page);
  await page.locator("button.bento-fab, [aria-label=\"Compose\"]").first().click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  await expect(page.locator("#editor-to-why")).toBeHidden(); // plain mail has nothing to say there
  await page.locator("#editor-from").selectOption("messages");
  const why = page.locator("#editor-to-why");
  const send = page.locator("#editor-send");
  await page.locator("#editor-to").fill("24273");
  await expect(why).toBeVisible();
  await expect(why).toContainText(/isn't a full phone number/i);
  await expect(send).toBeDisabled();
  await page.locator("#editor-to").fill("(330) 555-0123");
  await expect(why).toBeHidden();
  await expect(send).toBeEnabled();
  await expect(send).toHaveText(/Send to \(330\) 555-0123 \(new conversation if there isn't one\)/);
  const box = await send.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  if (process.env.BENTO_SHOTS) await page.screenshot({ path: path.join(process.env.BENTO_SHOTS, "number.png") });
  await page.locator("#editor-body").fill("on my way");
  const saved = page.waitForRequest((r) => r.method() === "PATCH" && (r.postData() || "").includes("messages:new:13305550123"));
  const queued = page.waitForResponse((r) => r.url().endsWith("/send") && r.request().method() === "POST");
  await send.click();
  await saved;
  expect((await queued).status()).toBe(200); // the server takes a whole number with no conversation behind it
});

// a2922: picking From reads that account's names first, and the answer used to put the old draft back over what he typed.
test("flow 9l: what is typed in Compose while the names load is still there, and goes out", async ({ page }) => {
  page.setDefaultTimeout(15_000);
  await openList(page);
  await page.locator("#compose-btn").click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  let letThrough;
  const held = new Promise((resolve) => { letThrough = resolve; });
  await page.route("**/api/recipients?source=messages**", async (route) => { await held; await route.continue(); });
  const asked = page.waitForRequest((r) => r.url().includes("/api/recipients?source=messages"));
  const answered = page.waitForResponse((r) => r.url().includes("/api/recipients?source=messages"));
  await page.locator("#editor-from").selectOption("messages");
  await asked;
  await page.locator("#editor-to").fill("(330) 555-0123");
  await page.locator("#editor-body").fill("on my way");
  letThrough();
  await answered;
  await expect(page.locator("#editor-to")).toHaveAttribute("list", "editor-to-list"); // it has become a text by now
  await expect(page.locator("#editor-to")).toHaveValue("(330) 555-0123");
  await expect(page.locator("#editor-body")).toHaveValue("on my way");
  await expect(page.locator("#editor-send")).toBeEnabled();
});

// Slack is a sending source: a Slack thread is presented exactly like a Gmail thread AND offers a
// reply (Slack posts it back into the thread). Same email-shaped header with a "to …" line (the DM
// members), no participants row, the same toolbar, plus an "Open in Slack" link. (a2769)
test("flow 11: a Slack thread is email-shaped and offers a reply", async ({ page }) => {
  await openThreadMatching(page, /Jparrish|ping on the thing|on it, sending/i);
  await expect(page.locator("#detail-view")).toContainText(/ping on the thing|on it, sending/i);

  // Same header shape as Gmail: a "to …" line naming the DM member (not the fallback "to …"), and no
  // separate participants row. Asserted on the newest card, which opens expanded — earlier cards
  // collapse and hide their "to" line (a2793).
  await expect(page.locator("#detail-content .bento-msg__meta .bento-msg__to").last()).toBeVisible();
  await expect(page.locator("#detail-content .bento-msg__to").last()).toHaveText("to Jparrish");
  await expect(page.locator("#detail-view .bento-participants")).toHaveCount(0);

  // Slack can send: bottom reply pills (Reply only — no Reply all / Forward) and a per-message Reply.
  await expect(page.locator("#detail-view .bento-replypills")).toHaveCount(1);
  await expect(page.locator("#detail-view .bento-replypills .pf-v6-c-button__text", { hasText: /Reply/ }))
    .toHaveCount(1); // exactly one pill: Reply, not Reply all / Forward
  // The per-message Reply lives on the newest card, which opens expanded — earlier cards collapse and
  // hide their action icons (a2793).
  await expect(page.locator('#detail-view [aria-label="Reply"]').last()).toBeVisible();

  // Clicking Reply opens the Slack reply editor, not a plain email compose: the status line tells Scott
  // the reply posts into his Slack tab, and the email-only To field is hidden. This exercises the new
  // Slack reply path (openEditor → a Slack draft), which did not exist before this change.
  await page.locator('#detail-view [aria-label="Reply"]').last().click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  await expect(page.locator("#editor-status")).toContainText(/Slack/i);
  await expect(page.locator("#editor-to")).toBeHidden(); // no email recipient field for Slack (row hidden)
  await page.keyboard.press("Escape"); // close the editor
  await expect.poll(() => hidden(page, "#editor-view")).toBe(true);

  // Same email toolbar, plus Slack's link out.
  await expect(page.locator('#detail-actionrow button[aria-label="Archive"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Delete"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Move to"]')).toBeVisible();
  await expect(page.locator('#detail-actionrow button[aria-label="Open in Slack"]')).toHaveCount(1);
});

// A change Slack hasn't taken yet is said on the conversation's row: opening one that waits to be marked unread would
// read it, so the row is the only place that can say so (a2908). Once Slack has it, the row stops saying it.
test.describe("held actions", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route
  test("flow 11b: a row says what its service hasn't taken yet, and why, until it has (a2908)", async ({ page }) => {
    let held = [{ id: 1, action: "unread", thread_id: "slack:D0ABC456", reason: "no answer from the Slack tab", emoji: "" }];
    await page.route("**/api/actions/failures*", (route) => route.fulfill({ json: { failures: [], cursor: "", held } }));
    await openList(page);
    const row = page.locator("li.bento-thread").filter({ hasText: /Jparrish|ping on the thing|on it, sending/i }).first();
    const waiting = row.getByText("Waiting for Slack", { exact: true });
    await expect(waiting).toHaveAttribute("title", "Waiting for Slack: marking this unread. No answer from the Slack tab.");
    await expect(page.getByText(/^Waiting for /)).toHaveCount(1); // no other row says it
    held = [];
    await page.evaluate(() => pollActionFailures());
    await expect(waiting).toHaveCount(0);
  });
});

// The point of a2769: the three sources read as one presentation. Open a Gmail, a Slack and a
// Messages thread and confirm each draws the same header shape (avatar + sender, same toolbar).
// Gmail and Slack also carry the "to …" line; Messages drops it (a text's reads "to me"; a2807), so
// that assertion is skipped there. Only the reply box otherwise differs (absent for Messages).
test("flow 12: Gmail, Slack and Messages share one email-shaped presentation", async ({ page }) => {
  const openers = [
    { name: "gmail", re: null, canSend: true },
    { name: "slack", re: /Jparrish|ping on the thing|on it, sending/i, canSend: true },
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
    // Shared header shape: avatar, sender name, and -- on Gmail and Slack -- a "to …" line.
    const card = page.locator("#detail-content .bento-msg").last();
    await expect(card.locator(".bento-msg__avatar")).toBeVisible();
    await expect(card.locator(".bento-msg__name")).toBeVisible();
    if (o.name === "messages") await expect(card.locator(".bento-msg__to")).toHaveCount(0);
    else await expect(card.locator(".bento-msg__meta .bento-msg__to")).toContainText(/^to /);
    // Shared toolbar chrome.
    await expect(page.locator(".bento-mtoolbar .bento-back-btn")).toBeVisible();
    await expect(page.locator('#detail-actionrow button[aria-label="Archive"]')).toBeVisible();
    // The only presentation difference: the reply box, by send capability.
    await expect(page.locator("#detail-view .bento-replypills")).toHaveCount(o.canSend ? 1 : 0);
  }
});

// a2793: a multi-message thread reads like Gmail -- earlier cards collapse to a single line (avatar,
// sender, date, snippet), the newest opens expanded with its "to …" line and action icons. Clicking a
// collapsed card expands it. A card with no recipient shows no "to …" line at all (the old "to …"
// placeholder was the bug Scott saw on channel posts and texts).
test("flow 16: chat messages all render expanded; a recipient-less card shows no 'to' line (a2890)", async ({ page }) => {
  await stabilizeOpenThread(page); // keep a background sync from re-rendering mid-assert
  await openThreadMatching(page, /Jparrish|ping on the thing|on it, sending/i);
  const cards = page.locator("#detail-content .bento-msg");
  await expect.poll(() => cards.count()).toBe(2);
  const oldest = cards.first(); // "ping on the thing"
  const newest = cards.last();  // "on it, sending"

  // A chat conversation reads as a run of open bubbles: EVERY message is expanded, keyed off the chat
  // source, not just the newest (email-style collapse of older messages is covered by flow 15's long
  // Gmail thread). So both cards show their "to …" line and action icons, with no collapsed preview.
  for (const card of [oldest, newest]) {
    await expect(card).toHaveClass(/is-open/);
    await expect(card).not.toHaveClass(/is-collapsed/);
    await expect(card.locator(".bento-msg__meta .bento-msg__to")).toBeVisible();
    await expect(card.locator('[aria-label="Star"], [aria-label="Starred"]')).toBeVisible();
    await expect(card.locator(".bento-msg__preview")).toBeHidden();
    await expect(card.locator(".bento-msg__avatar")).toBeVisible();
    await expect(card.locator(".bento-msg__name")).toBeVisible();
  }

  // A recipient-less card (a Slack channel post, recipientHint → "") renders no "to …" line at all,
  // not even expanded -- never the old "to …" placeholder. Back to the list first (we are in the
  // detail view), then find the channel post by its unique token.
  await openList(page);
  await page.fill("#search-input", "Channelpost");
  await page.press("#search-input", "Enter");
  const chanRow = page.locator("li.bento-thread").filter({ hasText: /Channelpost|Priya/i }).first();
  await expect(chanRow).toBeVisible();
  await chanRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  const chanCard = page.locator("#detail-content .bento-msg").last();
  await expect(chanCard).toHaveClass(/is-open/); // single message -> opens expanded
  await expect(chanCard.locator(".bento-msg__to")).toHaveCount(0); // no "to …" line rendered
});

// a2793: email's collapse behaviour holds at phone width (~400px), where .bento-msg__right wraps to
// its own line. The collapsed card still hides its "to" line and icons; the newest stays expanded. Run
// on a Gmail thread -- chat threads render every message expanded now (a2890), so collapse is a mail trait.
test("flow 17: collapsed cards hold at mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 844 });
  await openList(page);
  await page.fill("#search-input", "Pagingthread");
  await page.press("#search-input", "Enter");
  const longRow = page.locator("li.bento-thread").filter({ hasText: /Pagingthread/i }).first();
  await expect(longRow).toBeVisible();
  await longRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  const cards = page.locator("#detail-content .bento-msg");
  await expect.poll(() => cards.count()).toBe(50); // the newest page of the 55-message thread
  // The newest (last) card is expanded; the oldest loaded (first) is collapsed, its "to" line and
  // star icon hidden -- the mobile wrap must not undo the collapse.
  await expect(cards.last()).toHaveClass(/is-open/);
  await expect(cards.first()).toHaveClass(/is-collapsed/);
  await expect(cards.first().locator(".bento-msg__meta")).toBeHidden();
  await expect(cards.first().locator('[aria-label="Star"], [aria-label="Starred"]')).toBeHidden();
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
  await openThreadMatching(page, /Jparrish|ping on the thing|on it, sending/i);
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

// a2771: the inbox list's name column names WHO a conversation is with, like Gmail — never a bare
// "me". The hard case is a chat whose only stored line is Scott's own: the sender is "me", so the
// name must come from the other party (the DM contact / channel), not collapse to "me".
test("flow 15: the list names who a one-line chat is with, never a bare 'me'", async ({ page }) => {
  await openList(page);
  // A text whose single stored line Scott sent: the contact names the row, then "me".
  const textRow = page.locator("li.bento-thread").filter({ hasText: /on my way, 5 min/i }).first();
  await expect(textRow).toBeVisible();
  await expect(textRow.locator(".bento-thread__names")).toHaveText("Casey, me");
  // A Slack DM Scott posted in, same rule: the other member names the row.
  const slackRow = page.locator("li.bento-thread").filter({ hasText: /shipping it now/i }).first();
  await expect(slackRow).toBeVisible();
  await expect(slackRow.locator(".bento-thread__names")).toHaveText("Devin, me");
});

// Move-to is a composite: it labels the thread AND archives it. A dropped archive leaves the thread
// labelled-but-still-in-inbox (the mail bounces back). Guard that the archive is actually POSTed, not just
// removed from the view.
test("flow 8: Move-to POSTs an archive action, not just a label", async ({ page }) => {
  const actionPosts = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/actions") {
      try { actionPosts.push(JSON.parse(req.postData() || "{}")); } catch (e) { /* ignore */ }
    }
  });
  await openList(page);
  await page.locator("li.bento-thread").first().click();
  await page.locator('#detail-actionrow button[aria-label="Move to"]').click();
  await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
  await page.locator(".bento-picker__row--move").first().click();
  await expect
    .poll(() => actionPosts.filter((b) => b.action === "archive").length, { timeout: 15_000 })
    .toBeGreaterThan(0);
});

// Regression (a2766): a delete the server could not record (it returns 200 with applied:0 -- e.g. the
// thread was re-keyed by a sync just before) must NOT look like a success. The row is removed optimistically; if the short count is swallowed, the mail silently
// stays gone from the list yet bounces back on the next sync with no warning. Guard that the page
// surfaces a danger toast and reloads so the conversation comes back.
test("flow 9: a delete the server does not record warns and restores the conversation", async ({ page }) => {
  // Intercept the POST so the server records nothing, as a stale/re-keyed thread id would. Hold the answer until
  // the row has been seen to leave.
  let answer;
  const seen = new Promise((resolve) => { answer = resolve; });
  await page.route("**/api/actions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await seen;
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
  answer(); // the server records 0, so the app must warn and reload, bringing the conversation back
  const toast = page.locator("#bento-toast.pf-m-danger, #bento-toast .pf-m-danger");
  await expect(toast).toContainText(/restored/i, { timeout: 15_000 });
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0);
});

// Regression (a2795): Scott archived a chat and it kept coming back: a list asked for before the server had the
// archive still has the row. And (a2834) leaving Bento while Undo was on offer lost the archive.
test.describe("held archive", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route
  const archiveFirst = async (page) => {
    const id = await page.evaluate(() => allThreads[0].thread_id);
    await page.evaluate((x) => doThreadAction("archive", [x]), id);
    return id;
  };
  const listed = (page, id) => page.evaluate((x) => allThreads.some((t) => t.thread_id === x), id);
  // Whether the server has it in the inbox, whatever the page shows.
  const onServer = (page, id) => page.evaluate(async (x) =>
    (await (await fetch("/api/threads?limit=200")).json()).threads.some((t) => t.thread_id === x), id);
  // Hold the page's timers, so a busy machine can't use up the Undo offer's 8 seconds before the test presses it.
  const holdTimers = (page) => page.clock.pauseAt(Date.now() + 300_000);
  const labelsOf = (page, id) => page.evaluate(async (x) => {
    const thread = await (await fetch("/api/threads/" + encodeURIComponent(x))).json();
    return [...new Set(thread.messages.flatMap((m) => m.labels.map((l) => l.id)))].sort((a, b) => a - b);
  }, id);

  // Mail with no label yet: an earlier flow may have left Acme on some.
  const unlabelled = (page, n) => page.evaluate((count) =>
    allThreads.filter((t) => t.source === "gmail" && !t.labels.length).slice(0, count).map((t) => t.thread_id), n);

  test("flow 9b: an archived row stays gone through a refresh, and Undo still brings it back", async ({ page }) => {
    await page.clock.install();
    await openList(page);
    const t0 = await total(page);
    const id = await archiveFirst(page);
    await page.evaluate(() => loadThreads());
    expect(await listed(page, id)).toBe(false);
    await expect.poll(() => total(page)).toBe(t0 - 1);
    await page.locator("#bento-toast").getByText("Undo").click();
    await expect.poll(() => total(page)).toBe(t0);
    expect(await listed(page, id)).toBe(true);
    await expect.poll(() => onServer(page, id)).toBe(true);
    await page.evaluate(() => loadThreads());
    expect(await listed(page, id)).toBe(true);
  });

  for (const [how, leave] of [
    ["reloading", (page) => page.reload()],
    ["going elsewhere", (page) => page.goto("about:blank")],
    ["closing the tab", (page) => page.close()],
  ]) {
    test(`flow 9d: an archive survives ${how} right after the press`, async ({ page, context }) => {
      await openList(page);
      const id = await archiveFirst(page);
      await leave(page);
      const other = await context.newPage();
      await openList(other);
      await expect.poll(() => onServer(other, id)).toBe(false);
      // Put it back for the flows after this one.
      await other.evaluate((x) => fetch("/api/actions", { method: "POST",
        body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), id);
    });
  }

  test("flow 9e: an Undo that comes too late says so and leaves the row gone", async ({ page }) => {
    await openList(page);
    const id = await archiveFirst(page);
    await expect.poll(() => onServer(page, id)).toBe(false);
    await page.route("**/api/actions/undo", (route) => route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ undone: [], refused: route.request().postDataJSON().ids.map((x) => ({ id: x, reason: "sent" })) }) }));
    await page.locator("#bento-toast").getByText("Undo").click();
    await expect(page.locator("#bento-toast")).toContainText(/too late to undo/i);
    await expect.poll(() => listed(page, id)).toBe(false);
    await page.unroute("**/api/actions/undo");
    await page.evaluate((x) => fetch("/api/actions", { method: "POST",
      body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), id);
  });

  test("flow 9f: a POST that never got through is sent again as the same press, then the row comes back", async ({ page }) => {
    const keys = [];
    await page.route("**/api/actions", (route) => {
      keys.push(route.request().postDataJSON().client_key);
      return route.abort();
    });
    await openList(page);
    const id = await archiveFirst(page);
    expect(await listed(page, id)).toBe(false);
    await expect(page.locator("#bento-toast")).toContainText(/couldn't apply.*can't be reached/i);
    expect(await listed(page, id)).toBe(true);
    expect(keys.length).toBe(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  test("flow 9i: a POST whose answer was lost is sent again, applies once, and can be undone", async ({ page }) => {
    const posts = [];
    await page.route("**/api/actions", async (route) => {
      const resp = await route.fetch(); // the server has it either way
      posts.push({ key: route.request().postDataJSON().client_key, ids: (await resp.json()).actions.map((a) => a.id) });
      return posts.length === 1 ? route.abort() : route.fulfill({ response: resp });
    });
    await openList(page);
    const id = await archiveFirst(page);
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[1]).toEqual(posts[0]);
    const undone = page.waitForResponse((r) => r.url().endsWith("/api/actions/undo"));
    await page.locator("#bento-toast").getByText("Undo").click();
    expect((await (await undone).json()).undone).toEqual(posts[0].ids);
    expect(await onServer(page, id)).toBe(true);
    expect(await listed(page, id)).toBe(true);
  });

  for (const [how, fail, says] of [
    ["never gets through", (route) => route.abort(), /couldn't undo.*can't be reached/i],
    ["breaks the server", (route) => route.fulfill({ status: 500, contentType: "application/json",
      body: JSON.stringify({ error: "boom" }) }), /couldn't undo.*boom/i],
  ]) {
    test(`flow 9j: an Undo that ${how} says so and shows what the server has`, async ({ page }) => {
      await page.route("**/api/actions/undo", fail);
      await openList(page);
      const id = await archiveFirst(page);
      await expect.poll(() => onServer(page, id)).toBe(false);
      await page.locator("#bento-toast").getByText("Undo").click();
      await expect(page.locator("#bento-toast")).toContainText(says);
      await expect.poll(() => listed(page, id)).toBe(false);
      await page.evaluate((x) => fetch("/api/actions", { method: "POST",
        body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), id);
    });
  }

  test("flow 9k: a bulk Move to undone in part keeps its label only where it stayed moved", async ({ page }) => {
    // The server hears of the first conversation only; the answer calls the other one too late.
    await page.route("**/api/actions/undo", async (route) => {
      const [first, late] = route.request().postDataJSON().ids;
      const resp = await route.fetch({ postData: JSON.stringify({ ids: [first] }) });
      const answer = await resp.json();
      await route.fulfill({ response: resp, json: { ...answer, refused: [{ id: late, reason: "sent" }] } });
    });
    await page.clock.install();
    await openList(page);
    await holdTimers(page);
    const ids = await unlabelled(page, 2);
    expect(ids).toHaveLength(2);
    const before = [await labelsOf(page, ids[0]), await labelsOf(page, ids[1])];
    await page.evaluate((x) => { doMoveTo(x); }, ids);
    await expect.poll(() => hidden(page, "#label-picker-view")).toBe(false);
    await page.locator(".bento-picker__row--move", { hasText: "Acme" }).click(); // archiving takes a triage label off again
    await expect.poll(() => onServer(page, ids[1])).toBe(false);
    // The label is a write of its own, which the archive doesn't wait for.
    for (const n of [0, 1]) await expect.poll(() => labelsOf(page, ids[n])).not.toEqual(before[n]);
    const moved = await labelsOf(page, ids[1]);
    await page.locator("#bento-toast").getByText("Undo").click();
    await expect(page.locator("#bento-toast")).toContainText(/too late to undo for 1 of 2/i);
    await expect.poll(() => labelsOf(page, ids[0])).toEqual(before[0]);
    expect(await onServer(page, ids[0])).toBe(true);
    expect(await labelsOf(page, ids[1])).toEqual(moved);
    expect(await onServer(page, ids[1])).toBe(false);
  });

  test("flow 9m: Undo of a Move whose label is still on its way takes that label off too", async ({ page }) => {
    // The label reaches the server only after the Undo has been answered, and after the restore if that doesn't wait.
    let letGo;
    const undoAnswered = new Promise((resolve) => { letGo = resolve; });
    let restored;
    const restoreAnswered = new Promise((resolve) => { restored = resolve; });
    const labelWrites = [];
    // The Move-to's label apply goes to /api/threads/<id>/labels; the Undo's restore now goes to the batched
    // /api/threads/labels (a3051). Catch both, and tell a restore (a remove) from the apply by body shape.
    await page.route(/\/api\/threads\/(labels|[^/]+\/labels)$/, async (route) => {
      const body = route.request().postDataJSON();
      const isRestore = Array.isArray(body.threads)
        ? body.threads.some((t) => t.remove && t.remove.length)
        : (body.remove && body.remove.length);
      labelWrites.push(body);
      if (labelWrites.length === 1) {
        await undoAnswered;
        await Promise.race([restoreAnswered, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      }
      await route.fulfill({ response: await route.fetch() });
      labelWrites[labelWrites.indexOf(body)] = "answered";
      if (isRestore) restored();
    });
    await page.route("**/api/actions/undo", async (route) => {
      await route.fulfill({ response: await route.fetch() });
      letGo();
    });
    await page.clock.install();
    await openList(page);
    await holdTimers(page);
    const [id] = await unlabelled(page, 1);
    const before = await labelsOf(page, id);
    await page.evaluate((x) => { doMoveTo([x]); }, id);
    await page.locator(".bento-picker__row--move", { hasText: "Acme" }).click();
    await page.locator("#bento-toast").getByText("Undo").click();
    await expect.poll(() => labelWrites).toEqual(["answered", "answered"]);
    expect(await labelsOf(page, id)).toEqual(before);
    expect(await onServer(page, id)).toBe(true);
  });

  test("flow 9g: two quick actions both reach the server, and Undo takes back only the second", async ({ page }) => {
    await openList(page);
    const [first, second] = await page.evaluate(() => {
      const ids = allThreads.slice(0, 2).map((t) => t.thread_id);
      ids.forEach((x) => doThreadAction("archive", [x]));
      return ids;
    });
    await page.locator("#bento-toast").getByText("Undo").click();
    await expect.poll(() => onServer(page, first)).toBe(false);
    await expect.poll(() => onServer(page, second)).toBe(true);
    expect(await listed(page, first)).toBe(false);
    expect(await listed(page, second)).toBe(true);
    await page.evaluate((x) => fetch("/api/actions", { method: "POST",
      body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), first);
  });

  for (const back of [true, false]) {
    test(`flow 9h: a change feed from before the Undo can't take the row away; the next one ${back ? "agrees" : "says it did leave"}`, async ({ page }) => {
      await page.route("**/api/sync?**", (route) => route.abort()); // only the feeds below
      await page.clock.install();
      await openList(page);
      const id = await archiveFirst(page);
      await page.locator("#bento-toast").getByText("Undo").click();
      const feed = (gone, threads) => page.evaluate(([g, t]) =>
        onCacheDelta({ threads: allThreads.filter((x) => t.includes(x.thread_id)), tombstones: { threads: g } }), [gone, threads]);
      await feed([id], []);
      expect(await listed(page, id)).toBe(true);
      await expect.poll(() => onServer(page, id)).toBe(true);
      // The server has the Undo before the page has its answer, which starts the wait anew: landing after the clock
      // moves on, it would leave the row waiting for one more feed (a2924).
      await expect.poll(() => page.evaluate(() => actionWrites.length)).toBe(0);
      await feed([], []); // too soon to tell
      expect(await listed(page, id)).toBe(true);
      await page.clock.fastForward(6_000);
      // An Undo the feed hadn't heard of is in the next one. Otherwise another device archived it after the Undo.
      // Poll, not a one-shot read: onCacheDelta settles allThreads asynchronously, so under load the row's
      // departure can lag the feed() call (this was flow 9h's load-sensitive flake). Same idiom as flows 9f/9j.
      await feed([], back ? [id] : []);
      await expect.poll(() => listed(page, id)).toBe(back);
      await feed([], []);
      await expect.poll(() => listed(page, id)).toBe(back);
    });
  }

  test("flow 9c: a list asked for before the archive was recorded can't bring the row back", async ({ page }) => {
    // The archive is answered only once the list has been asked for: the other way round, the list is the newer word
    // and this server, which records nothing, still has the row. A change feed landing in between would hide that.
    let listAsked;
    const asked = new Promise((resolve) => { listAsked = resolve; });
    await page.route("**/api/sync?**", (route) => route.abort());
    await page.route("**/api/actions", async (route) => {
      await asked;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ applied: 1 }) });
    });
    await page.clock.install();
    await openList(page);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route("**/api/threads?**", async (route) => {
      const resp = await route.fetch();
      listAsked();
      await held;
      await route.fulfill({ response: resp });
    });
    const id = await archiveFirst(page);
    await page.evaluate(() => { window.slowLoad = loadThreads(); });
    await expect.poll(() => page.evaluate(() => unsettledActions[0].settledAt)).toBeGreaterThan(0);
    release();
    await page.evaluate(() => window.slowLoad);
    expect(await listed(page, id)).toBe(false);
    // Asked again once it is settled, the server's answer stands (here it recorded nothing). Wait past the 3s a
    // background delta still counts as older than the action.
    await page.clock.fastForward(5_000);
    await page.evaluate(() => loadThreads());
    expect(await listed(page, id)).toBe(true);
  });
});

// Regression (a2766): the other way a POST can fail -- the server refuses the POST with a 5xx.
// fetch does not reject on an HTTP error status, so without the resp.ok check the refusal is
// swallowed exactly like the applied:0 case. Guard that a refused POST also warns and restores.
test("flow 10: a delete the server refuses (5xx) warns and restores the conversation", async ({ page }) => {
  let answer;
  const seen = new Promise((resolve) => { answer = resolve; });
  await page.route("**/api/actions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await seen;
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
  answer(); // the server refuses, so the app must warn, say why, and put it back
  const toast = page.locator("#bento-toast.pf-m-danger, #bento-toast .pf-m-danger");
  await expect(toast).toContainText(/couldn't apply.*boom/i, { timeout: 15_000 });
  await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0);
});

// A bulk press can break partway: some conversations are saved, and the answer is still an error. The list must then
// show what the server has, not put every row back.
test("flow 10a: after an error from the server the list shows what was saved", async ({ page }) => {
  await page.route("**/api/actions", async (route) => {
    await route.fetch(); // saved, all the same
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
  });
  await openList(page);
  const id = await page.evaluate(() => allThreads[0].thread_id);
  await page.evaluate((x) => doThreadAction("archive", [x]), id);
  await expect(page.locator("#bento-toast")).toContainText(/couldn't apply.*boom/i);
  await expect.poll(() => page.evaluate((x) => allThreads.some((t) => t.thread_id === x), id)).toBe(false);
  await page.unroute("**/api/actions");
  await page.evaluate((x) => fetch("/api/actions", { method: "POST",
    body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), id);
});

// Regression (a3006): a change feed asked for before the archive was saved, and answered after the list was read
// again, still has the conversation in the inbox. It must not put it back over the newer list.
test.describe("late change feed", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route

  const listed = (page, id) => page.evaluate((x) => allThreads.some((t) => t.thread_id === x), id);
  const putBack = async (page, id) => {
    await page.unrouteAll({ behavior: "wait" });
    await page.evaluate((x) => fetch("/api/actions", { method: "POST",
      body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), id);
  };

  // Another device archives it, or moves it back.
  const elsewhere = async (page, action, id) => expect(await page.evaluate(([a, x]) => fetch("/api/actions", {
    method: "POST", body: JSON.stringify({ action: a, thread_ids: [x] }) }).then((r) => r.ok), [action, id])).toBe(true);
  // One more poll; false while another is on its way.
  const poll = (page) => page.evaluate(() => bentoCache.syncNow(onCacheDelta).then((delta) => delta !== null));
  const waiting = (page) => page.evaluate(() => heldNewRows.map((t) => t.thread_id));
  // Open the list and name a conversation in it, once the first feed is in: that one only says what is there, not
  // what has left.
  const openWithFeed = async (page) => {
    await openList(page);
    await expect.poll(() => poll(page)).toBe(true);
    return page.evaluate(() => {
      const t = allThreads.find((x) => x.source === "gmail" && x.subject);
      return { id: t.thread_id, subject: t.subject };
    });
  };
  const archivedElsewhere = async (page, id) => {
    await elsewhere(page, "archive", id);
    await expect.poll(async () => { await poll(page); return listed(page, id); }).toBe(false);
  };
  // It leaves and comes back while Scott is further down the list, so it waits behind the "N new" pill.
  const parkBehindPill = async (page, id) => {
    await archivedElsewhere(page, id);
    await page.locator(".bento-list-section").evaluate((sec) => { sec.scrollTop = 300; });
    await elsewhere(page, "unarchive", id);
    await expect.poll(async () => { await poll(page); return waiting(page); }).toEqual([id]);
    await expect(page.locator(".bento-new-pill")).toHaveText("1 new");
    expect(await listed(page, id)).toBe(false);
  };

  test("flow 10c: a change feed older than the list does not bring an archived conversation back", async ({ page }) => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let asked;
    const feedRead = new Promise((resolve) => { asked = resolve; });
    await page.route("**/api/sync?*", async (route) => {
      const answer = await route.fetch(); // as the server has it now
      asked(await answer.json());
      await held;
      await route.fulfill({ response: answer });
    });
    await page.route("**/api/actions", async (route) => {
      await route.fetch(); // saved, all the same
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
    });
    await openList(page);
    const id = await page.evaluate(() => allThreads[0].thread_id);
    const listed = () => page.evaluate((x) => allThreads.some((t) => t.thread_id === x), id);
    expect((await feedRead).threads.map((t) => t.thread_id)).toContain(id);
    const reread = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/threads");
    await page.evaluate((x) => doThreadAction("archive", [x]), id);
    await expect(page.locator("#bento-toast")).toContainText(/couldn't apply.*boom/i);
    await reread;
    await expect(page.locator(".bento-listbar__refresh")).not.toHaveClass(/is-spinning/);
    expect(await listed()).toBe(false);
    // The feed's cursor is kept last, just before the list on screen hears of it.
    const applied = page.evaluate(() => new Promise((resolve) => {
      const settle = settleUndone;
      settleUndone = (delta) => { setTimeout(resolve, 0); return settle(delta); };
    }));
    release();
    await applied;
    expect(await listed()).toBe(false);
    await page.unrouteAll({ behavior: "wait" });
    await page.evaluate((x) => fetch("/api/actions", { method: "POST",
      body: JSON.stringify({ action: "unarchive", thread_ids: [x] }) }), id);
  });

  // Regression (a3031): the pill stayed on screen for good once it had been used.
  test("flow 10f: pressing the new pill shows what was waiting and takes the pill away", async ({ page }) => {
    const { id } = await openWithFeed(page);
    const pill = page.locator(".bento-new-pill");
    await parkBehindPill(page, id);
    await expect(pill).toBeVisible();
    await pill.click();
    expect(await listed(page, id)).toBe(true);
    await expect(pill).toBeHidden();
  });

  // Regression (a3031): the inbox never heard of a feed that landed during a search, and was shown again as it stood
  // before the search.
  for (const change of ["leaves", "arrives", "was waiting behind the pill"]) {
    test(`flow 10g: leaving a search shows the inbox as it is now, when mail ${change}`, async ({ page }) => {
      const { id } = await openWithFeed(page);
      const other = await page.evaluate((x) => allThreads.find((t) => t.source === "gmail" && t.thread_id !== x).thread_id, id);
      if (change === "arrives") await archivedElsewhere(page, id);
      if (change === "was waiting behind the pill") await parkBehindPill(page, id);
      await page.fill("#search-input", "running late");
      await page.press("#search-input", "Enter");
      await expect(page.locator("li.bento-thread")).toHaveCount(1);

      const [action, moved] = { leaves: ["archive", id], arrives: ["unarchive", id] }[change] || ["archive", other];
      await elsewhere(page, action, moved);
      // The device's own copy of the inbox hears of every feed, so it says when this one is in.
      await expect.poll(async () => {
        await poll(page);
        return page.evaluate(async (x) => (await bentoCache.getList(selection)).some((t) => t.thread_id === x), moved);
      }).toBe(action === "unarchive");
      await expect(page.locator(".bento-search-header")).toContainText("running late");

      await page.click('button[aria-label="Clear search"]');
      await expect.poll(() => listed(page, moved)).toBe(action === "unarchive");
      await expect.poll(() => listed(page, id)).toBe(change !== "leaves");
      expect(await waiting(page)).toEqual([]);
      await expect(page.locator(".bento-new-pill").filter({ visible: true })).toHaveCount(0);
      await expect(page.locator(".bento-listbar__refresh")).not.toHaveClass(/is-spinning/);
      await putBack(page, moved);
    });
  }

  // So does what waits behind the pill: a feed during a search can take that away too, and no later one says so again.
  test("flow 10h: the new pill does not bring back what left while a search was on screen", async ({ page }) => {
    const { id } = await openWithFeed(page);
    await parkBehindPill(page, id);
    await page.fill("#search-input", "running late");
    await page.press("#search-input", "Enter");
    await expect(page.locator("li.bento-thread")).toHaveCount(1);
    await elsewhere(page, "archive", id);
    await expect.poll(async () => { await poll(page); return waiting(page); }).toEqual([]);
    await page.click('button[aria-label="Clear search"]');
    await expect.poll(() => total(page)).toBeGreaterThan(0);
    expect(await listed(page, id)).toBe(false);
    await expect(page.locator(".bento-new-pill").filter({ visible: true })).toHaveCount(0);
    await putBack(page, id);
  });
});

// Regression (a2795 M24): the server accepts the delete, then the extension fails it a while later. The app must
// hear of it on a later poll, say so, and put the conversation back.
test.describe("late failure", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route
  test("flow 10b: a delete that fails later warns and puts the conversation back", async ({ page }) => {
    await page.route("**/api/actions", (route) => (route.request().method() === "POST"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ applied: 1 }) })
      : route.continue()));
    let failed = false;
    await page.route("**/api/actions/failures**", (route) => {
      const since = new URL(route.request().url()).searchParams.get("since");
      const failures = failed && since === "early" ? [{ id: 484, action: "delete", thread_id: "messenger:42", result: "x" }] : [];
      return route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ failures, cursor: failures.length ? "late" : "early" }) });
    });
    await page.clock.install();
    await openList(page);
    const t0 = await total(page);
    await page.locator("li.bento-thread").first().click();
    await page.locator('#detail-actionrow button[aria-label="Delete"]').click();
    await expect.poll(() => total(page), { timeout: 5_000 }).toBe(t0 - 1);
    await page.clock.fastForward(30_000); // past the undo window, and past a poll that has nothing to say
    await expect(page.locator("#bento-toast.pf-m-danger, #bento-toast .pf-m-danger")).toHaveCount(0);
    failed = true;
    await page.clock.fastForward(25_000);
    const toast = page.locator("#bento-toast.pf-m-danger, #bento-toast .pf-m-danger");
    await expect(toast).toContainText(/couldn't delete that chat.*back in your inbox/i, { timeout: 15_000 });
    await expect.poll(() => total(page), { timeout: 15_000 }).toBe(t0);
  });
});

// Regression: on desktop (>= 48rem) an open thread must scroll. #detail-view is a grid item
// in the 1fr "main" row; without min-height:0 the row grows to the thread's full content
// height and .bento-page's overflow:hidden clips everything past the first screen, so nothing
// scrolls (mobile, where #detail-view is a fixed overlay, was unaffected). The pane must stay
// bounded by the viewport and its content must scroll. Content-height-independent: we force the
// open thread's content taller than the pane so the assertion holds whatever the seed renders.
test("flow 11: an open thread scrolls at desktop width", async ({ page }) => {
  await stabilizeOpenThread(page); // keep a background sync from dropping the injected scroll spacer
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

// Regression (a2768): saving an account's colour must show everywhere at once -- the Settings account
// list and the inbox rows' account dots, not just the sidebar -- and without a reload. Before the fix
// the save repainted the sidebar alone, leaving the Settings list and the list rows on their old
// colour until a browser hard refresh.
test("flow 12: a new account colour repaints the Settings list and inbox rows live", async ({ page }) => {
  await openList(page);

  const bg = (loc) => loc.evaluate((el) => getComputedStyle(el).backgroundColor);
  // Any gmail inbox row's account dot: all 50 belong to the "Test" account, tagged by aria-label.
  const inboxDot = page.locator('li.bento-thread .bento-account-dot[aria-label="Account: Test"]').first();
  await expect(inboxDot).toBeVisible();
  const beforeInbox = await bg(inboxDot);

  // Open Settings -> Accounts -> Test.
  await page.locator("#settings-btn").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(false);
  const testRow = page
    .locator("#settings-view .bento-account-row")
    .filter({ has: page.locator(".bento-account-row__title", { hasText: /^Test$/ }) });
  await expect(testRow).toHaveCount(1);
  // The Settings list dot is re-queried live (populateAccounts rebuilds the row on save).
  const settingsDot = () =>
    page
      .locator("#settings-view .bento-account-row")
      .filter({ has: page.locator(".bento-account-row__title", { hasText: /^Test$/ }) })
      .locator(".bento-account-dot")
      .first();
  await testRow.locator(".bento-account-row__open").click();
  await expect.poll(() => hidden(page, "#account-detail-view")).toBe(false);

  // Pick a distinctive colour and fire the change event the picker listens for.
  const TARGET = "rgb(18, 52, 86)"; // #123456
  await page.locator("#acct-detail-color").evaluate((el) => {
    el.value = "#123456";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.locator("#account-detail-form")).toContainText("Saved.", { timeout: 10_000 });

  // No reload, no further navigation since the save: both surfaces must already carry the new colour.
  await expect.poll(() => bg(settingsDot()), { timeout: 10_000 }).toBe(TARGET);
  await expect.poll(() => bg(inboxDot), { timeout: 10_000 }).toBe(TARGET);
  expect(beforeInbox).not.toBe(TARGET); // the colour genuinely changed from its seeded default

  // And it persists as the overlays close back to the list (still no reload).
  await page.locator("#account-detail-back").click();
  await expect.poll(() => hidden(page, "#account-detail-view")).toBe(true);
  await expect.poll(() => bg(settingsDot())).toBe(TARGET);
  await page.locator("#settings-back").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(true);
  await expect.poll(() => bg(inboxDot)).toBe(TARGET);
});

// Regression (a2768): the open thread must repaint too. An own message's avatar takes the account
// colour (senderColor -> accountColor), so changing that account's colour while its thread is open
// must recolour the avatar live -- the thread is never reopened or reloaded. Uses the Messages DM,
// whose "me" message is Scott's own and so carries the account colour.
test("flow 13: changing an account colour repaints the open thread live", async ({ page }) => {
  await openList(page);

  // Every message avatar's colour in the open thread. The own ("me") message's avatar is the one
  // tied to the account colour; asserting on the set is robust to which card holds it.
  const avatarColors = () =>
    page
      .locator("#detail-view .bento-msg__avatar")
      .evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));

  // Open the Messages conversation (it has an own "me" message).
  const msgRow = page
    .locator("li.bento-thread")
    .filter({ hasText: /running late|no worries, see you then|Jordan/i })
    .first();
  await expect(msgRow).toBeVisible();
  await msgRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  await expect.poll(async () => (await avatarColors()).length).toBeGreaterThan(0);

  const TARGET = "rgb(18, 52, 86)"; // #123456
  expect(await avatarColors()).not.toContain(TARGET); // own avatar starts on its seeded colour

  // Open Settings over the still-open thread and recolour the Messages account.
  await page.locator("#settings-btn").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(false);
  await page
    .locator("#settings-view .bento-account-row")
    .filter({ has: page.locator(".bento-account-row__title", { hasText: /^Messages$/ }) })
    .locator(".bento-account-row__open")
    .click();
  await expect.poll(() => hidden(page, "#account-detail-view")).toBe(false);
  await page.locator("#acct-detail-color").evaluate((el) => {
    el.value = "#123456";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.locator("#account-detail-form")).toContainText("Saved.", { timeout: 10_000 });

  // Close the overlays back to the SAME open thread (never reopened, never reloaded).
  await page.locator("#account-detail-back").click();
  await expect.poll(() => hidden(page, "#account-detail-view")).toBe(true);
  await page.locator("#settings-back").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(true);
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);

  // The own message's avatar now carries the new account colour.
  await expect.poll(async () => (await avatarColors()).includes(TARGET), { timeout: 10_000 }).toBe(true);
});

// Messages photos: a Google Messages text with an image must render the image inline in the reader,
// as an <img> pointing at Bento's own /api/media endpoint (never a Google CDN). Found via search so
// the flow doesn't depend on where the seeded thread lands in the paged list.
test("flow 14: a Messages thread's photo renders inline in the reader", async ({ page }) => {
  await openList(page);
  await page.fill("#search-input", "trail"); // unique to the seeded photo message's body
  await page.press("#search-input", "Enter");
  const photoRow = page
    .locator("li.bento-thread")
    .filter({ hasText: /picture from the trail|Alex Photo/i })
    .first();
  await expect(photoRow).toBeVisible();
  await photoRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  const photo = page.locator('#detail-view img[src^="/api/media?id="]').first();
  await expect(photo).toBeVisible();
  // A click opens it at full size (a2913).
  await expect(photo.locator("xpath=..")).toHaveAttribute("href", (await photo.getAttribute("src")) || "");
});

// Thread paging (a2772): a long conversation loads its newest page of messages with a "Load older"
// control at the top; one click pages the rest in, in place. The page size is a global Setting.
// Found via search so the flow doesn't depend on where the seeded long thread lands in the list.
test("flow 15: a long thread loads a page at a time with Load older", async ({ page }) => {
  await openList(page);

  // The page size shows in Settings, defaulting to 50.
  await page.locator("#settings-btn").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(false);
  await expect(page.locator("#set-thread-page-size")).toHaveValue("50");
  await page.locator("#settings-back").click();
  await expect.poll(() => hidden(page, "#settings-view")).toBe(true);

  // Open the 55-message conversation via its unique token.
  await page.fill("#search-input", "Pagingthread");
  await page.press("#search-input", "Enter");
  const longRow = page
    .locator("li.bento-thread")
    .filter({ hasText: /Pagingthread/i })
    .first();
  await expect(longRow).toBeVisible();
  await longRow.click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);

  // Only the newest page (50) is loaded, with a "Load older" control above the oldest card.
  await expect.poll(() => page.locator("#detail-view .bento-msg").count()).toBe(50);
  await expect(page.locator("#detail-view .bento-load-older button")).toBeVisible();

  // Expand the oldest loaded card and note its viewport position; both must survive loading older.
  const anchor = page.locator("#detail-view .bento-msg").first();
  await anchor.locator(".bento-msg__head").click();
  await expect(anchor).toHaveClass(/is-open/);
  const anchorText = (await anchor.locator(".bento-msg__name").first().innerText()).trim();
  const anchorExact = new RegExp("^" + anchorText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$");
  const yBefore = (await anchor.boundingBox()).y;

  // Loading older brings the remaining five messages in; the whole thread is now present and the
  // control is gone (the start of the thread is reached).
  await page.locator("#detail-view .bento-load-older button").click();
  await expect.poll(() => page.locator("#detail-view .bento-msg").count()).toBe(55);
  await expect(page.locator("#detail-view .bento-load-older")).toHaveCount(0);

  // The card the reader had expanded is still expanded and still at the same place on screen: the
  // existing cards were never re-rendered, and the scroll was anchored across the prepend.
  const sameCard = page
    .locator("#detail-view .bento-msg")
    .filter({ has: page.locator(".bento-msg__name", { hasText: anchorExact }) })
    .first();
  await expect(sameCard).toHaveClass(/is-open/);
  const yAfter = (await sameCard.boundingBox()).y;
  expect(Math.abs(yAfter - yBefore)).toBeLessThan(4);
});

// --- Offline mode (service worker) -----------------------------------------
// These prove the worker that /sw.js now serves actually works: an offline reload still paints,
// and a new deploy is picked up on the next load instead of pinning a stale shell. Each test gets
// a fresh browser context, so the worker, its caches and IndexedDB all start empty.

test("flow offline: a reload with no network serves the cached shell and the inbox", async ({
  page,
  context,
}) => {
  await openList(page); // online: registers the worker, precaches the shell, fills IndexedDB
  await waitForControllingWorker(page);
  await expect.poll(() => shellCaches(page)).not.toHaveLength(0);
  // Let the first delta sync land, so the cold cache is seeded and survives (see cache.js reset path).
  await expect
    .poll(() => page.evaluate(async () => {
      const l = await window.BentoCache.getList({ kind: "allinboxes" });
      return l ? l.length : 0;
    }))
    .toBeGreaterThan(0);

  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("#page")).toBeVisible(); // shell painted from the worker cache
    // Inbox painted from IndexedDB (a2787's cache-first startup), with every /api call failing.
    await page.waitForSelector("li.bento-thread", { timeout: 20_000 });
    expect(await rowCount(page)).toBeGreaterThan(0);
  } finally {
    await context.setOffline(false);
  }
});

test("flow offline: a new deploy is picked up on the next load, dropping the stale shell", async ({
  page,
}) => {
  const webDir = process.env.BENTO_WEB_DIR;
  test.skip(!webDir, "BENTO_WEB_DIR not set — cannot simulate a deploy");

  await openList(page);
  await waitForControllingWorker(page);
  const before = await shellCaches(page);
  expect(before.length).toBeGreaterThan(0);

  // Simulate a deploy: change the shipped shell. The server stamps the worker's cache name with a
  // content hash of the shell, so this changes /sw.js's bytes. The marker is unreferenced, so it
  // only moves the hash — it never joins the precache or the running app.
  fs.writeFileSync(path.join(webDir, "__deploy_marker.js"), `// deploy ${Date.now()}\n`);

  await page.reload({ waitUntil: "domcontentloaded" });
  // The browser refetches the no-cache worker, sees new bytes, installs it, and its activate handler
  // deletes every cache but the new one — so no stale shell is pinned across the deploy.
  await expect
    .poll(
      async () => {
        const now = await shellCaches(page);
        return now.length === 1 && now[0] !== before[0];
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  // And the freshly cached shell still runs: the inbox paints after the swap.
  await page.waitForSelector("li.bento-thread", { timeout: 20_000 });
});

// a2859: opening an unread Messenger chat now marks it read, like Gmail/Slack. The read stays Bento-local (no
// "Seen") unless the Messenger mirror is on, and it survives navigating away and reopening -- it is no longer
// re-lit -- so the toolbar then offers Mark unread. (Was a2795: opening left it unread.)
test("flow 23: opening an unread Messenger chat marks it read, and it stays read after navigating away", async ({ page }) => {
  const markRead = page.locator('.bento-mtoolbar button[aria-label="Mark read"]');
  const markUnread = page.locator('.bento-mtoolbar button[aria-label="Mark unread"]');
  const unread = () => page.evaluate(() => fetch("/api/threads/messenger%3A7001").then((r) => r.json()).then((t) => t.unread));
  const openChat = async () => {
    await openList(page);
    await page.fill("#search-input", "Unreadchat");
    await page.press("#search-input", "Enter");
    await page.locator("li.bento-thread").filter({ hasText: "Unreadchat" }).first().click();
    await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  };
  await openChat();
  // Opening marked it read: the read lands server-side and the toolbar now offers Mark unread.
  await expect.poll(unread).toBe(false);
  await expect(markUnread).toHaveCount(1);
  await expect(markRead).toHaveCount(0);
  // Navigate away and reopen: the read sticks (it is not re-lit), so it opens read again.
  await openChat();
  expect(await unread()).toBe(false);
  await expect(markUnread).toHaveCount(1);
  await expect(markRead).toHaveCount(0);
});

test("flow 24: closing a Gmail reply hands its last words to Gmail's Drafts, and discarding takes them out", async ({ page }) => {
  await openList(page);
  await page.locator("li.bento-thread", { hasText: "Subject number" }).first().click();
  // ?v=: these are the extension's endpoints. The gate now admits only the server's own version (a2856),
  // so present it like a current extension would, read from /api/version.
  const { version: v } = await (await page.request.get("/api/version")).json();
  const waiting = () => page.evaluate((ver) => fetch("/api/gmail-drafts/pending?account=test@example.com&v=" + ver)
    .then((res) => res.json()).then((data) => data.drafts.map((d) => [d.body, d.discard])), v);
  const reply = () => page.locator('#detail-view [aria-label="Reply"]').last().click();
  await reply();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  expect(await waiting()).toEqual([]); // nothing goes while Scott is still writing
  await page.locator("#editor-body").pressSequentially("typed just before closing");
  await page.keyboard.press("Escape"); // sooner than the autosave
  await expect.poll(waiting).toEqual([["typed just before closing", false]]);
  await reply(); // picks the same draft up again
  await expect(page.locator("#editor-body")).toHaveValue("typed just before closing");
  await page.locator("#editor-discard").click();
  await expect.poll(async () => (await waiting()).every(([, discard]) => discard)).toBe(true);
});

// Last, because it adds a message to a conversation the flows above count.
test("flow 18: a Slack reply shows in its thread as it is sent, then as itself (a2805)", async ({ page }) => {
  await openThreadMatching(page, /Jparrish|ping on the thing|on it, sending/i);
  await page.locator('#detail-view [aria-label="Reply"]').last().click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
  // It names the message it answers, and goes in that message's thread, not the conversation (a2910).
  await expect(page.locator("#editor-replying")).toContainText("Replying in a thread to Test");
  await expect(page.locator("#editor-replying")).toContainText("on it, sending");
  await page.fill("#editor-body", "sent from the editor & back");
  await page.click("#editor-send");
  await expect.poll(() => hidden(page, "#editor-view")).toBe(true);
  const sending = page.locator("#detail-content .bento-msg--pending");
  await expect(sending).toHaveCount(1);
  await expect(sending).toContainText("sent from the editor & back");
  const queued = (await (await page.request.get("/api/drafts")).json()).drafts.find((d) => d.body.startsWith("sent from the editor"));
  expect([queued.slack_channel, queued.slack_conv_id]).toEqual(["1797000000.000001", "D0ABC456"]);
  await expect(sending).toContainText("Sending…");

  // The extension reads it back from Slack: the message itself takes the bubble's place.
  const ts = Date.now() / 1000;
  const { version: v } = await (await page.request.get("/api/version")).json();
  const resp = await page.request.post("/api/ingest?v=" + v, { data: { account: "slack", source: "slack", messages: [{
    source_message_id: String(ts), source_thread_id: "D0ABC456", from_name: "Scott", from_address: "self", to: "Jparrish",
    subject: "sent from the editor", body_text: "sent from the editor &amp; back", chip: "DM", ts }] } });
  expect((await resp.json()).stored).toBe(1);
  await expect(sending).toHaveCount(0, { timeout: 60_000 });
  await expect(page.locator("#detail-content .bento-msg").last()).toContainText("sent from the editor");
});

// Texting from Bento (a2819): the test plays the extension, first failing the send, then delivering it.
test("flow 22: a text that didn't go says why and survives a reload, and Retry sends it", async ({ page }) => {
  await page.goto("/#thread/" + encodeURIComponent("messages:c-solo"));
  const input = page.getByRole("textbox", { name: "Text message" });
  await expect(input).toBeVisible();
  await input.fill("on my way");
  await page.getByRole("button", { name: "Reply", exact: true }).last().click(); // his words stay, the bar appears
  await expect(page.locator(".bento-chatcompose__replybar")).toContainText("Replying to");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("on my way");
  await input.press("Enter");
  await expect(page.locator(".bento-chatcompose__replybar")).toHaveCount(0);
  const bubble = page.locator(".bento-textsend");
  await expect(bubble).toContainText("Handing it to Google Messages…");
  await expect(input).toHaveValue("");
  // ?v=: these are the extension's endpoints. The gate now admits only the server's own version (a2856),
  // so present it like a current extension would, read from /api/version.
  const { version: v } = await (await page.request.get("/api/version")).json();
  const api = (path, body) => page.evaluate(([to, data]) => fetch(to, data && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  }).then((res) => res.json()), [path, body]);
  const deliver = async (outcome) => {
    let sends = [];
    await expect.poll(async () => {
      // The text an earlier flow left in the queue may be handed out along with this one.
      sends = (await api("/api/sends/pending?account=messages&v=" + v)).sends
        .filter((draft) => draft.thread_id === "messages:c-solo");
      return sends.map((draft) => [draft.source, draft.thread_id, draft.body, !!draft.reply_to_message_id]);
    }).toEqual([["messages", "messages:c-solo", "on my way", true]]);
    await expect(bubble).toContainText("Waiting for you to press Send in Google Messages");
    await api("/api/sends/report?v=" + v, { results: [{ id: sends[0].id, ...outcome }] });
  };
  await deliver({ ok: false, error: "Google Messages isn't open in Chrome; not sent" });
  await expect(bubble).toContainText("Not sent: Google Messages isn't open");
  await page.reload();
  await expect(bubble).toContainText("Not sent: Google Messages isn't open");
  await bubble.getByRole("button", { name: "Edit" }).click();
  await expect(input).toHaveValue("on my way");
  await expect(page.locator(".bento-chatcompose__replybar")).toContainText("Replying to"); // still a reply
  await expect(bubble).toHaveCount(0);
  await input.press("Enter");
  await deliver({ ok: false, error: "not sent" });
  await expect(bubble).toContainText("Not sent: not sent");
  await input.fill("second text"); // written while the first still sits there unsent
  await input.press("Enter");
  await expect.poll(async () => (await api("/api/drafts")).drafts.map((d) => [d.body, d.state]))
    .toEqual(expect.arrayContaining([["on my way", "draft"], ["second text", "queued"]]));
  const second = (await api("/api/drafts")).drafts.find((d) => d.body === "second text");
  await page.evaluate((id) => fetch(`/api/drafts/${id}`, { method: "DELETE" }), second.id);
  await page.reload();
  await bubble.getByRole("button", { name: "Retry" }).click();
  await deliver({ ok: true });
  await expect(bubble).toContainText("Sent");
});

// Fix 1 (a2872): clicking a nav entry that is ALREADY the current view must re-fetch its list from the
// server, not silently do nothing. All inboxes is current right after load, so re-clicking it is the
// clearest case -- the cached rows stay on screen (stale-while-revalidate) while a fresh GET goes out.
test("flow 18: re-clicking the current nav entry re-fetches its list from the server (a2872)", async ({ page }) => {
  await openList(page);
  await expect(page.locator(".bento-allinboxes")).toBeVisible();
  const refetch = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/threads" && r.request().method() === "GET",
    { timeout: 30_000 },
  );
  await page.locator(".bento-allinboxes").click();
  const resp = await refetch; // a re-click of the current view DID hit the server
  // All inboxes is unscoped -- the re-fetch pins it to no single account.
  expect(new URL(resp.url()).searchParams.get("account")).toBeNull();
  // Stale-while-revalidate kept the list visible throughout; it was never wiped to a blank/Loading state.
  await expect(page.locator("li.bento-thread").first()).toBeVisible();
});

// Fix 2 (a2872): a unified Starred sits directly under All inboxes and lists every enabled account's
// starred threads with no account scope. The star POST applies the reserved Starred label server-side
// at once (the hold only defers the Gmail mirror), so the view can read what was just starred.
test("flow 19: a unified Starred under All inboxes lists starred threads across accounts (a2872)", async ({ page }) => {
  await openList(page);
  // Star the first unstarred thread in All inboxes and remember it, so the assertion below is robust to
  // any threads earlier flows may already have starred in the shared test DB.
  const top = page.locator("li.bento-thread").filter({ has: page.locator('[aria-label="Star"]') }).first();
  const starredSubject = (await top.locator(".bento-thread__subject").innerText()).trim();
  const starPost = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/actions" && r.request().method() === "POST",
  );
  await top.locator('[aria-label="Star"]').click();
  await starPost;
  // The Starred entry is a top-level row under All inboxes, not one of the per-account Starred folders
  // (those are nested inside their account sections).
  const starredNav = page.locator("#folder-list > li > button").filter({ hasText: "Starred" });
  await expect(starredNav).toHaveCount(1);
  const starredList = page.waitForResponse(
    (r) => {
      const u = new URL(r.url());
      return (
        u.pathname === "/api/threads" &&
        u.searchParams.get("folder") === "starred" &&
        r.request().method() === "GET"
      );
    },
    { timeout: 30_000 },
  );
  await starredNav.click();
  const resp = await starredList;
  // Unified: the account param is the empty-string union marker (no real account), so the server
  // unions every enabled account's starred threads rather than scoping to one.
  expect(new URL(resp.url()).searchParams.get("account")).toBe("");
  // The thread just starred shows up in the unified Starred view.
  await expect(
    page.locator("li.bento-thread").filter({ hasText: starredSubject }),
  ).toHaveCount(1);
});

// Platform phrase search (a2871): searching a phrase submits a per-account search to every source that can
// search its own web history, shows a per-source "searching…" status, and folds an older hit in once that
// source reports. The test plays the extension worker: it ingests the older Slack hit and reports every
// submitted account done, so the strip settles and the merged hit appears. LAST, because the ingest adds a
// conversation; it is dated by its own id and found only by a UNIQUE token, so it never disturbs the counts
// above. Keyed on source-UNIQUE text ("Slack"), never a shared chip, per the seed-ripple gotcha.
test("flow 25: an exact-phrase search runs on each source and merges an older hit when it reports", async ({ page }) => {
  const PHRASE = "Zebraphrase"; // not in the seed -> the stored search starts empty, so the merge is unmistakable
  const { version: v } = await (await page.request.get("/api/version")).json();
  const api = (path, body) => page.evaluate(([to, data]) => fetch(to, data && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  }).then((res) => res.json()), [path, body]);
  const status = () => page.evaluate((q) => fetch("/api/search/status?q=" + encodeURIComponent(q))
    .then((r) => r.json()), PHRASE);

  await openList(page);
  await page.fill("#search-input", PHRASE);
  await page.press("#search-input", "Enter");

  // The per-source strip shows Slack (a source whose history Bento can search) spinning. Descriptor label,
  // not a source name; a shared chip like "DM" would collide with other seeded rows, so key on "Slack".
  await expect(page.locator(".bento-search-strip__row--running", { hasText: "Searching Slack" })).toHaveCount(1);
  // Nothing older yet: the stored search found no match for the unique phrase.
  await expect(page.locator("li.bento-thread")).toHaveCount(0);

  // Play the worker. Ingest Slack's older hit first (independent of the park), then report every submitted
  // account done. A report for an account the server never saw queued is ignored, and the app fires its
  // per-account POSTs together, so this reports each account as it shows up and loops until the STRIP has no
  // spinner left -- not until the server calls the phrase done. The strip now appears before the submits land,
  // so a slow submit can put an account on the strip after an earlier status looked done; keying off the
  // running rows keeps reporting until every account that ever appears has settled (robust to a late submit).
  const ingest = await page.request.post("/api/ingest?v=" + v, { data: { account: "slack", source: "slack", messages: [{
    source_message_id: "1700000000.000100", source_thread_id: "DZEBRA", from_name: "Robin", from_address: "", to: "Robin",
    subject: PHRASE + " — found deep in Slack history", body_text: PHRASE + " older match", chip: "DM",
    ts: 1_700_000_000 }] } });
  expect((await ingest.json()).stored).toBe(1);
  await expect.poll(async () => {
    const s = await status();
    for (const a of s.accounts) {
      if (a.state !== "done") {
        await api("/api/search/report?v=" + v, { account: a.account, query: PHRASE, found: a.account === "slack" ? 1 : 0, done: true });
      }
    }
    return (await page.locator(".bento-search-strip__row--running").count()) === 0;
  }).toBe(true);

  // The poll re-fetches the stored search, so the older Slack hit merges into the list; and the Slack strip
  // row settles to done with its one hit. Both prove the fold-in + the clear end state.
  await expect(page.locator("li.bento-thread", { hasText: PHRASE })).toHaveCount(1, { timeout: 30_000 });
  await expect(page.locator(".bento-search-strip__row--done", { hasText: "Slack · 1 found" })).toHaveCount(1, { timeout: 30_000 });
  // The app settles the rows on its own ~1.5s poll loop, so give the "no spinner left" end state the same
  // generous window as the merge/done assertions above rather than the default 5s, which can flake under a
  // slow CI runner where the final poll lands late.
  await expect(page.locator(".bento-search-strip__row--running")).toHaveCount(0, { timeout: 30_000 });
});

// Search used to stop at the newest 200 matches, so an old one a platform had found was cut off (a2988).
test.describe("search paging", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route

  test("flow 36: search shows 25 results, Load more adds 25, and a platform's old hit is listed first", async ({ page }) => {
    const PHRASE = "Quaggaphrase"; // not in the seed
    const { version: v } = await (await page.request.get("/api/version")).json();
    const post = (path, data) => page.request.post(path + "?v=" + v, { data });
    const slack = (n, ts) => ({ source_message_id: ts + ".000100", source_thread_id: "DQUAGGA" + n, from_name: "Robin " + n,
      from_address: "", to: "Robin " + n, subject: PHRASE + " " + n, body_text: PHRASE + " " + n, chip: "DM", ts });
    const local = Array.from({ length: 59 }, (_, n) => slack(n, 1_690_000_000 + n * 1000));
    expect((await (await post("/api/ingest", { account: "slack", source: "slack", messages: local })).json()).stored).toBe(59);

    await openList(page);
    await page.fill("#search-input", PHRASE);
    await page.press("#search-input", "Enter");
    const rows = page.locator("li.bento-thread");
    const more = page.locator(".bento-load-more button");
    const range = page.locator(".bento-listbar__range");
    await expect(rows).toHaveCount(25);
    await expect(range).toHaveText("1–25 of 59");
    await expect(more).toHaveText("Load more (34)");

    await more.click();
    await expect(rows).toHaveCount(50);
    await expect(more).toHaveText("Load more (9)");

    // Slack's own search brings back one older than all of them: it goes on top, and the rows loaded so far stay.
    await post("/api/ingest", { account: "slack", source: "slack", view: "search", search_query: PHRASE,
      messages: [slack("ancient", 1_500_000_000)] });
    await expect.poll(async () => {
      const status = async () => (await page.request.get("/api/search/status?q=" + PHRASE)).json();
      for (const a of (await status()).accounts) {
        if (a.state !== "done") {
          await post("/api/search/report", { account: a.account, query: PHRASE, found: a.account === "slack" ? 1 : 0, done: true });
        }
      }
      const s = await status();
      return s.accounts.length > 0 && s.done;
    }).toBe(true);
    await expect(rows.first()).toContainText(PHRASE + " ancient", { timeout: 30_000 });
    await expect(rows).toHaveCount(50);

    // A failed Load more keeps the rows and can be pressed again.
    const isSearch = (url) => url.pathname === "/api/threads" && url.searchParams.has("q");
    await page.route(isSearch, (route) => route.abort());
    await more.click();
    await expect(page.locator("#bento-toast")).toContainText("Couldn't load more results.");
    await expect(rows).toHaveCount(50);
    await page.unroute(isSearch);
    await more.click();
    await expect(rows).toHaveCount(60);
    await expect(range).toHaveText("1–60 of 60");
    await expect(more).toHaveCount(0);
  });
});

// a2871 follow-up: the enabled accounts (/api/accounts) and the source declarations (/api/sources) are read at
// startup AFTER the inbox is shown, so a phrase search fired in that gap used to compute an empty submit set and
// silently run no platform search -- no per-source strip, no merged older hits (it also explains flow 25/36's
// intermittent "strip missing" under load). startPlatformSearch now waits for the first read of each before
// deciding. Timing-free: each test HOLDS one read with page.route, searches, sees the stored rows land anyway,
// then releases it and watches the platform search submit. Both FAIL without the fix (nothing is ever submitted).
test.describe("a search before startup has read accounts or sources (a2871)", () => {
  test.use({ serviceWorkers: "block" }); // a worker's cached GETs would slip past page.route

  // Ingest a stored hit for the phrase, run the search with `hold` held, assert the stored row shows but no
  // platform search has gone out yet, then release `hold` and assert the per-source strip appears.
  async function heldSearch(page, hold, phrase) {
    const { version: v } = await (await page.request.get("/api/version")).json();
    await page.request.post("/api/ingest?v=" + v, { data: { account: "slack", source: "slack", messages: [{
      source_message_id: "1690000500.000100", source_thread_id: "D" + phrase, from_name: "Robin", from_address: "",
      to: "Robin", subject: phrase + " stored", body_text: phrase + " stored match", chip: "DM", ts: 1_690_000_500 }] } });

    await openList(page); // the inbox loads without waiting for the held read
    await page.fill("#search-input", phrase);
    await page.press("#search-input", "Enter");

    // The stored search is NOT gated: its one row shows while the read is still held...
    await expect(page.locator("li.bento-thread", { hasText: phrase })).toHaveCount(1, { timeout: 30_000 });
    // ...and nothing has been submitted to any source yet, because the values the submit set needs aren't in.
    await expect(page.locator(".bento-search-strip__row--running")).toHaveCount(0);

    // Release the read: the waiting platform search now submits and the per-source strip appears.
    const submitted = page.waitForRequest(
      (r) => new URL(r.url()).pathname === "/api/search" && r.method() === "POST", { timeout: 30_000 });
    hold.release();
    await submitted;
    await expect(page.locator(".bento-search-strip__row--running", { hasText: "Searching Slack" }))
      .toHaveCount(1, { timeout: 30_000 });
  }

  function holdRoute(page, pattern) {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    return page.route(pattern, async (route) => { await held; await route.continue(); })
      .then(() => ({ release }));
  }

  test("flow 43: one fired before the accounts read runs the platform search once it lands", async ({ page }) => {
    const hold = await holdRoute(page, "**/api/accounts");
    await heldSearch(page, hold, "Okapiphrase"); // not in the seed
  });

  test("flow 44: one fired before the source declarations land runs it once they do", async ({ page }) => {
    // A fresh context has no cached declarations, so BENTO_SOURCES starts empty until /api/sources lands.
    const hold = await holdRoute(page, "**/api/sources");
    await heldSearch(page, hold, "Tapirphrase"); // not in the seed
  });
});

// a2875 part 3: starring a conversation has no optimistic Starred count, so the fix refreshes the
// sidebar from the server after the star lands. The crux is that a GET /api/folders fires after the
// star POST and the unified Starred badge then shows a non-zero count.
test("flow 20: starring refreshes the sidebar's Starred count from the server (a2875)", async ({ page }) => {
  await openList(page);
  // The Starred badge counts UNREAD starred conversations (Gmail-style, a2882), so star an UNREAD row or the
  // badge stays 0. Unread rows carry .is-unread; the seed makes every third gmail thread unread.
  const top = page.locator("li.bento-thread.is-unread").filter({ has: page.locator('[aria-label="Star"]') }).first();
  // The page asks for the counts once by itself too, last of all its start-up reads: only a request made after the
  // server has taken the star is this refresh (a2922).
  let starred = false;
  page.on("response", (r) => {
    if (new URL(r.url()).pathname === "/api/actions" && r.request().method() === "POST") starred = true;
  });
  const refreshed = page.waitForRequest((r) => starred && new URL(r.url()).pathname === "/api/folders", { timeout: 30_000 });
  await top.locator('[aria-label="Star"]').click();
  const resp = await (await refreshed).response(); // the star triggered a sidebar count refresh
  const folders = await resp.json();
  expect(Number(folders.all_inboxes.starred)).toBeGreaterThan(0);
  // The unified Starred row under All inboxes now carries a count badge (absent at zero).
  const starredNav = page.locator("#folder-list > li > button").filter({ hasText: "Starred" });
  await expect(starredNav).toContainText(/\d/);
});

// a2875/a2895: Slack exposes who reacted. The reactions on a message fold into ONE cluster tucked over the
// card's bottom-right corner; clicking it opens a panel that names who reacted (the names kept from #174).
// The cluster renders outside the collapsible body, so it shows even on a collapsed older card. The cluster
// never toggles a reaction.
test("flow 21: clicking the reactions cluster shows who reacted (a2875/a2895)", async ({ page }) => {
  await openThreadMatching(page, /ping on the thing|on it, sending/i);
  const cluster = page.locator('#detail-view .bento-reaction[aria-label="Show who reacted"]').first();
  await expect(cluster).toBeVisible();
  // The seed's reaction has a count of 2 (June Parrish and Test), so the cluster carries the combined count.
  await expect(cluster).toContainText("2");
  await cluster.click();
  const panel = page.locator("#detail-view .bento-reactdetail").first();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("June Parrish");
});

// a2895 phone width: the reaction gestures a thumb uses. A short tap on the cluster shows who reacted; a long
// press (500ms) on a message opens the React menu; a touch that moves (a scroll) never opens it. The cluster
// still never toggles a reaction.
test.describe("reactions on a phone", () => {
  test.use({ viewport: { width: 390, height: 780 }, hasTouch: true });
  test("flow 26: a tap on the cluster shows who reacted, scrolling never reacts, a long press opens React (a2895)", async ({ page }) => {
    await openThreadMatching(page, /ping on the thing|on it, sending/i);
    const reactMenu = page.locator("#detail-view .bento-msg__react .bento-overflow__menu").first();
    const panel = page.locator("#detail-view .bento-reactdetail").first();
    await expect(reactMenu).toBeHidden();

    // A short tap on the cluster shows who reacted (the open/close toggle and no-POST are the unit test's job).
    const cluster = page.locator('#detail-view .bento-reaction[aria-label="Show who reacted"]').first();
    await cluster.tap();
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("June Parrish");

    // A touch that begins on a message and then MOVES is a scroll: the long press is cancelled, React stays shut.
    await page.evaluate(() => {
      const card = document.querySelector("#detail-view .bento-msg");
      const start = new Touch({ identifier: 1, target: card, clientX: 20, clientY: 120 });
      card.dispatchEvent(new TouchEvent("touchstart", { touches: [start], cancelable: true, bubbles: true }));
      const moved = new Touch({ identifier: 1, target: card, clientX: 20, clientY: 40 });
      card.dispatchEvent(new TouchEvent("touchmove", { touches: [moved], cancelable: true, bubbles: true }));
      const ended = new Touch({ identifier: 1, target: card, clientX: 20, clientY: 40 });
      card.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [ended], cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(700);
    await expect(reactMenu).toBeHidden();

    // A touch held still for 500ms is a long press: the React menu opens (done last, as the hold leaves no touchend).
    await page.evaluate(() => {
      const card = document.querySelector("#detail-view .bento-msg");
      const start = new Touch({ identifier: 2, target: card, clientX: 20, clientY: 120 });
      card.dispatchEvent(new TouchEvent("touchstart", { touches: [start], cancelable: true, bubbles: true }));
    });
    await expect(reactMenu).toBeVisible();
  });
});

// a2885: the list bulk toolbar is pinned to the top of the scrolling list pane (Gmail-style), so the bulk
// actions stay reachable at any scroll depth. The crux is that after scrolling the list to the very bottom
// the toolbar still sits at the top of the pane, not scrolled off with the rows.
test("flow 27: the list toolbar stays pinned to the top of the list pane when the list is scrolled to the bottom (a2885)", async ({ page }) => {
  await openList(page);
  const listbar = page.locator(".bento-listbar");
  await expect(listbar).toBeVisible();
  const pane = page.locator(".bento-list-section");
  // There must be enough rows to actually scroll, or "stays pinned" proves nothing.
  await pane.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  // Scrolled to the bottom, the toolbar is still in the viewport and its top sits at the top of the pane.
  await expect(listbar).toBeInViewport();
  const offset = await page.evaluate(() => {
    const bar = document.querySelector(".bento-listbar").getBoundingClientRect();
    const p = document.querySelector(".bento-list-section").getBoundingClientRect();
    return bar.top - p.top;
  });
  expect(Math.abs(offset)).toBeLessThanOrEqual(2); // sticky: the bar's top rides the top of the list pane
});

// a2885: the list bulk toolbar and the open-conversation (reader) toolbar render the SAME action set --
// same named SVG icons and the same tooltip wording -- because both are built from the shared BENTO_ACTIONS
// descriptors with cardIcon(svgIcon(...)). Guards against the two drifting (the bulk bar used to use emoji glyphs).
test("flow 28: the list bulk toolbar matches the reader toolbar's action set, with named SVG icons not emoji (a2885)", async ({ page }) => {
  await openList(page);
  // Select a couple of rows to reveal the bulk actions.
  const cbs = page.locator(".bento-thread__cb");
  expect(await cbs.count()).toBeGreaterThanOrEqual(2);
  await cbs.nth(0).click();
  await cbs.nth(1).click();
  await expect(page.locator(".bento-listbar__selactions")).toHaveClass(/is-shown/);

  // The bulk actions are the shared set, in the reader's order, each a named SVG icon (not an emoji glyph).
  const bulkButtons = page.locator(".bento-listbar__selactions button");
  const bulkLabels = await bulkButtons.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  expect(bulkLabels).toEqual(["Archive", "Delete", "Mark read", "Mark unread", "Snooze", "Move to", "Labels"]);
  expect(await bulkButtons.locator("svg").count()).toBe(bulkLabels.length); // every action is an inline SVG icon
  // No leftover emoji text content in the bulk buttons.
  const bulkText = (await bulkButtons.allInnerTexts()).join("").trim();
  expect(bulkText).toBe("");

  // Open a Gmail thread and read its reader toolbar's actions.
  await page.locator("li.bento-thread").first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  const readerLabels = await page.locator(".bento-mtoolbar__left button")
    .evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  // Every shared bulk action's tooltip appears in the reader toolbar too (read/unread is one toggling button
  // there, shown as whichever applies), proving both toolbars draw from the one shared action set.
  for (const label of ["Archive", "Delete", "Snooze", "Move to", "Labels"]) {
    expect(readerLabels).toContain(label);
  }
  expect(readerLabels.some((l) => l === "Mark read" || l === "Mark unread")).toBe(true);
});

test("flow 29: a folder is never greyed just because its unread badge is zero (a2882)", async ({ page }) => {
  await openList(page);
  // Accounts expand by default, so a Gmail account's system folders render. Sent carries no badge now
  // (the badge counts unread, and Sent never badges), but it must read PLAIN, not muted — Gmail-style.
  const sent = page.locator("#folder-list button.pf-v6-c-nav__link").filter({ hasText: "Sent" }).first();
  await expect(sent).toBeVisible();
  // The muted "empty folder" treatment is gone entirely: no folder row is greyed by a zero badge.
  await expect(page.locator(".bento-folder--empty")).toHaveCount(0);
});

// Messages arriving used to put an empty box over the one he was typing in (a2915). Last, because it brings a chat
// to the top of the inbox, where flows above expect mail.
test("flow 30: what he types in a Messenger chat survives messages arriving, a reload, and one landing mid-click", async ({ page }) => {
  await page.goto("/#thread/" + encodeURIComponent("messenger:7001"));
  const input = page.locator(".bento-chatcompose__input");
  const quote = page.locator(".bento-chatcompose__replybar");
  const { version: v } = await (await page.request.get("/api/version")).json();
  const arrives = async (text) => {
    const ts = Date.now() / 1000;
    const resp = await page.request.post("/api/ingest?v=" + v, { data: { account: "messenger", source: "messenger", messages: [{
      source_message_id: "M7001_" + Math.round(ts * 1000), source_thread_id: "7001", from_name: "Ann", from_address: "friend", body_text: text, ts }] } });
    expect((await resp.json()).stored).toBe(1);
    await expect(page.locator("#detail-content .bento-msg", { hasText: text })).toHaveCount(1, { timeout: 60_000 });
  };
  await page.getByRole("button", { name: "Reply", exact: true }).first().click();
  await expect(input).toBeFocused();
  await input.pressSequentially("see you Friday");
  for (let i = 0; i < 6; i += 1) await page.keyboard.press("ArrowLeft");
  await arrives("first while typing");
  await page.keyboard.type("on "); // no click back into the box: the cursor never left it
  await expect(input).toHaveValue("see you on Friday");
  await expect(quote).toContainText("Replying to");
  const drafts = async () => (await (await page.request.get("/api/drafts")).json()).drafts
    .filter((d) => d.thread_id === "messenger:7001").map((d) => [d.body, d.state, !!d.reply_to_message_id]);
  await expect.poll(drafts).toEqual([["see you on Friday", "draft", true]]);

  await page.reload();
  await expect(input).toHaveValue("see you on Friday");
  await expect(quote).toContainText("Replying to");
  await page.getByRole("button", { name: "Send", exact: true }).hover();
  await page.mouse.down();
  await arrives("second, mid-click");
  await page.getByRole("button", { name: "Send", exact: true }).hover();
  await page.mouse.up();
  await expect(page.locator("#detail-content .bento-msg--pending")).toContainText("see you on Friday");
  await expect(input).toHaveValue("");
  await expect.poll(drafts).toEqual([["see you on Friday", "queued", true]]);

  await page.locator("#detail-content .bento-msg", { hasText: "first while typing" }).getByRole("button", { name: "Forward" }).click();
  await expect(page.locator("#editor-body")).toHaveValue(/^Forwarded from .+\n\nfirst while typing/);
  await expect(page.locator("#editor-to")).toBeVisible();
  await page.locator("#editor-discard").click();
});

// The heading quoted the chat's latest message, so words he never chose went out with the forward (a2940).
test("flow 30b: forwarding an older Slack message carries that message and no other", async ({ page }) => {
  await page.goto("/#thread/" + encodeURIComponent("slack:D0ABC456"));
  await page.locator("#detail-content .bento-msg", { hasText: "ping on the thing" }).getByRole("button", { name: "Forward" }).click();
  await expect(page.locator("#editor-body")).toHaveValue(/^Forwarded from DM with Jparrish\n\nping on the thing/);
  await expect(page.locator("#editor-body")).not.toHaveValue(/on it, sending/);
  await page.locator("#editor-discard").click();
});

// Opening Reply left the keyboard on the page, where "e" archives and "#" deletes (a2914).
test("flow 31: what he types after Reply lands in the message, and never archives or deletes", async ({ page }) => {
  const actions = [];
  page.on("request", (req) => { if (req.method() === "POST" && /\/api\/actions$/.test(req.url())) actions.push(JSON.parse(req.postData()).action); });
  const harmful = () => actions.filter((a) => a !== "read");
  await openList(page);
  await page.locator("li.bento-thread", { hasText: "Subject number" }).first().click();
  await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
  await page.locator('#detail-view [aria-label="Reply"]').last().click();
  const body = page.locator("#editor-body");
  await expect(body).toBeFocused();
  await page.keyboard.type("see # me");
  await expect(body).toHaveValue("see # me");
  await page.locator("#editor-discard").click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(true);

  await page.locator("#detail-view").getByRole("button", { name: /Forward/ }).last().click();
  await expect(page.locator("#editor-to")).toBeFocused();
  await expect(page.locator("#editor-forwarded")).toContainText("Gmail adds this message below yours");
  await expect(page.locator("#editor-forwarded")).toContainText("From:");
  await page.locator("#editor-discard").click();
  await expect.poll(() => hidden(page, "#editor-view")).toBe(true);

  await page.goto("/#thread/" + encodeURIComponent("messenger:7001"));
  const input = page.locator(".bento-chatcompose__input");
  await page.getByRole("button", { name: "Reply", exact: true }).first().click();
  await expect(input).toBeFocused();
  await input.evaluate((box) => box.blur()); // as a click on the page does
  await page.keyboard.type("e#e");
  await expect(input).toHaveValue("e#e");
  expect(harmful()).toEqual([]);
  expect(await hidden(page, "#detail-view")).toBe(false);
  await input.fill("");
  await page.getByRole("button", { name: "Cancel reply" }).click();
});

// Undo of a label put on several conversations sent its restores in turn, and Move to's only after the archive's own
// undo was answered, so a reload cancelled them (a2927). Eight conversations: more than the browser's six connections
// to one server, so some requests are still waiting when the page goes.
//
// The precondition (a2929): an Undo survives a reload once the Move is SAVED, not while it is still being saved. The
// Undo's label restore is chained on the label write resolving in the page (move.saved) and its archive undo on the
// archive resolving (p.saved); if a reload lands before both have, the page is torn down before either is sent and the
// Undo is lost. So this flow waits for the page to have settled the Move before pressing Undo -- the real usage -- and
// the window while a Move is still saving is a known, separate gap (reported, not fixed here).
test("flow 32: Undo of a Move to on several conversations survives a reload right after the Move is saved", async ({ page }) => {
  const NAME = "Undo reload";
  const COUNT = 8;
  await page.goto("/static/index.html");
  const made = await page.evaluate((name) => fetch("/api/labels", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
  }).then((r) => r.status), NAME);
  expect(made).toBe(200);
  await openList(page);
  const t0 = await total(page);
  const cbs = page.locator(".bento-thread__cb");
  for (let i = 0; i < COUNT; i += 1) await cbs.nth(i).click();
  const ids = [];
  let archived = false;
  // The page fires GET /api/folders three times per Move to: once as the move is requested, once as the label
  // write settles in the page (app-picker pickMoveLabel's saved.then) and once as the archive settles
  // (app-actions doThreadAction's p.saved.then). Three seen means both writes have resolved in the page -- the
  // signal that the Undo's two chained writes will actually be sent -- so it is what gates the Undo press below.
  let settled = 0;
  page.on("response", (r) => {
    const at = new URL(r.url()).pathname;
    if (r.request().method() === "GET" && at === "/api/folders") { settled += 1; return; }
    if (r.request().method() !== "POST" || r.status() !== 200) return;
    const m = /^\/api\/threads\/(.+)\/labels$/.exec(at);
    if (m) ids.push(m[1]);
    if (at === "/api/actions") archived = true;
  });
  await page.click('.bento-listbar__selactions button[aria-label="Move to"]');
  await page.locator("#picker-list .bento-picker__row--move", { hasText: NAME }).click();
  await expect.poll(() => [ids.length, archived]).toEqual([COUNT, true]);
  // Wait for the page to have SETTLED the Move, not just for the writes' network responses. The response events
  // above can fire before the page's fetch/json/reflect chain has resolved move.saved and p.saved; pressing Undo
  // and reloading in that gap sends neither the label restore nor the archive undo (proven under a forced delay).
  // No sleep, no retry, no longer timeout -- just the signal the page already gives once both writes are in.
  await expect.poll(() => settled).toBeGreaterThanOrEqual(3);
  const moved = ids.slice();
  const carrying = async () => {
    const threads = await Promise.all(moved.map(async (id) => (await page.request.get("/api/threads/" + id)).json()));
    return threads.filter((t) => t.labels.some((l) => l.path === NAME)).length;
  };
  // The Move-to applied on all COUNT (the label POSTs above already confirmed it). Don't re-read `carrying()`
  // here: those COUNT sequential GETs can eat the 8s undo window (UNDO_WINDOW_MS) on a slow runner, after which
  // hideToast has only removed the toast's class -- the dead Undo button is still in the DOM -- so a raw click
  // sends nothing and the reload looks like a lost Undo when the test was merely slow.

  // Press Undo and reload in one go, with no loop turn between for a late request to start in. Press ONLY an Undo
  // that is actually showing, and fail with a message that tells a lapsed window (nothing sent) apart from a real
  // undo failure (pressed, but the labels stay).
  await expect(page.locator("#bento-toast.is-shown button").filter({ hasText: "Undo" })).toBeVisible();
  const reloaded = page.waitForEvent("load");
  const pressed = await page.evaluate(() => {
    const toast = document.getElementById("bento-toast");
    const btn = [...document.querySelectorAll("#bento-toast button")].find((b) => b.textContent.trim() === "Undo");
    const showing = !!(toast && toast.classList.contains("is-shown")) && !!(btn && btn.offsetParent !== null);
    if (showing) btn.click();
    location.reload();
    return showing;
  });
  await reloaded;
  expect(pressed, "the undo window lapsed before the click, so Undo sent nothing").toBe(true);
  await expect.poll(carrying).toBe(0);
  await openList(page);
  expect(await total(page)).toBe(t0); // and the conversations are back in the inbox
});

// A source that couldn't be searched used to settle like one that was and had nothing (a2927).
test("flow 33: search names the sources it could not search, and why", async ({ page }) => {
  const PHRASE = "Yakphrase"; // in no conversation
  const { version: v } = await (await page.request.get("/api/version")).json();
  await openList(page);
  await page.fill("#search-input", PHRASE);
  await page.press("#search-input", "Enter");
  await expect(page.locator(".bento-search-strip__row--running", { hasText: "Searching Slack" })).toHaveCount(1);
  // Play the extension: Slack has no open tab, every other account was searched and has nothing.
  await expect.poll(async () => {
    const status = async () => (await page.request.get("/api/search/status?q=" + PHRASE)).json();
    for (const a of (await status()).accounts.filter((s) => s.state === "queued")) {
      await page.request.post("/api/search/report?v=" + v, { data: { account: a.account, query: PHRASE, found: 0, done: true,
        ...(a.account === "slack" ? { asked: false, reason: "no_tab" } : {}) } });
    }
    const s = await status();
    return s.accounts.length > 0 && s.done;
  }).toBe(true);
  await expect(page.locator(".bento-search-strip__row--unasked")).toHaveText(
    "Couldn't search Slack: it isn't open in a browser tab. Open it and search again.", { timeout: 30_000 });
  await expect(page.locator(".bento-search-strip__row--running")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator(".bento-search-strip__end")).toHaveCount(0); // no "No older matches."
});

// The bulk Labels button used to post to a conversation called "undefined", and Undo left a customer label off (a2905).
test("flow 34: the list's Labels labels every ticked conversation, and Undo puts a removed customer label back", async ({ page }) => {
  await openList(page);
  const api = async (url, data) => (await (data ? page.request.post(url, { data }) : page.request.get(url))).json();
  const all = (await api("/api/labels")).labels;
  const acme = all.find((l) => l.path === "organizations/Customers/Acme");
  const action = all.find((l) => l.path === "@Action");
  const posted = [];
  page.on("response", (r) => {
    const m = /^\/api\/threads\/(.+)\/labels$/.exec(new URL(r.url()).pathname);
    if (m && r.request().method() === "POST") posted.push([decodeURIComponent(m[1]), r.status()]);
  });
  // Tick the first two rows, open Labels, flip Acme and apply; gives the conversations it was sent for.
  const flipAcme = async () => {
    posted.length = 0;
    for (const i of [0, 1]) await page.locator(".bento-thread__cb").nth(i).check();
    await page.click('.bento-listbar__selactions button[aria-label="Labels"]');
    await page.locator("#pick-" + acme.id).click();
    await page.locator("#label-picker-view").getByRole("button", { name: "Apply" }).click();
    await expect.poll(() => posted.length).toBe(2);
    expect(posted.map(([, status]) => status)).toEqual([200, 200]);
    return posted.map(([id]) => id).sort();
  };
  const carrying = async (ids, label) => (await Promise.all(ids.map((id) => api("/api/threads/" + encodeURIComponent(id)))))
    .filter((t) => t.labels.some((l) => l.id === label.id)).length;

  const ids = await flipAcme();
  expect(new Set(ids).size).toBe(2);
  expect(await carrying(ids, acme)).toBe(2);
  for (const id of ids) await api("/api/threads/" + encodeURIComponent(id) + "/labels", { add: [action.id], remove: [] });
  await openList(page);
  expect(await flipAcme()).toEqual(ids);
  expect(await carrying(ids, acme)).toBe(0);
  await page.locator("#bento-toast button", { hasText: "Undo" }).click();
  await expect.poll(() => carrying(ids, acme)).toBe(2);
  expect(await carrying(ids, action)).toBe(2);
  for (const id of ids) await api("/api/threads/" + encodeURIComponent(id) + "/labels", { add: [], remove: [acme.id, action.id] });
});

// A chat's label can sit only on its list line, which the open conversation hides. After a reload the conversation
// then showed no label, and its picker had nothing to untick (a2991).
test("flow 37: an open Google Messages conversation shows and removes its label after a reload", async ({ page }) => {
  const LINE = "Lc-rb42_a2991";
  const words = "no worries, see you then …"; // the newest text as stored, so this line repeats it and is hidden
  const threadUrl = "/api/threads/" + encodeURIComponent("messages:c-rb42");
  const label = (await (await page.request.get("/api/labels")).json()).labels.find((l) => l.path === "organizations/Customers/Acme");
  const thread = async () => (await page.request.get(threadUrl)).json();
  const post = async (url, data) => expect((await page.request.post(url, { data })).ok()).toBe(true);
  const { version: v } = await (await page.request.get("/api/version")).json();
  await post("/api/ingest?v=" + v, { account: "messages", source: "messages", messages: [{
    source_message_id: LINE, source_thread_id: "c-rb42", from_name: "Jordan", to: "Jordan", chip: "DM",
    subject: words, snippet: words, body_text: words, ts: Date.parse("2026-12-21T11:00:00Z") / 1000,
  }] });
  await post("/api/messages/" + encodeURIComponent("messages:" + LINE) + "/labels", { add: [label.id], remove: [] });
  const before = await thread();
  expect(before.labels.map((l) => l.id)).toEqual([label.id]);
  expect(before.messages.flatMap((m) => m.labels)).toEqual([]); // on the conversation, on none of its messages

  const chip = page.locator("#detail-labels").getByText("Acme");
  await openThreadMatching(page, /see you then/);
  await expect(chip).toBeVisible();
  await page.click('#detail-view button[aria-label="Labels"]');
  const tick = page.locator("#pick-" + label.id);
  await expect(tick).toBeChecked();
  await tick.click();
  await page.locator("#label-picker-view").getByRole("button", { name: "Apply" }).click();
  await expect(chip).toHaveCount(0);
  await expect.poll(async () => (await thread()).labels).toEqual([]);
  await openThreadMatching(page, /see you then/); // and it stays off after another reload
  await expect(chip).toHaveCount(0);
});

// Google Messages has no labels of its own, so a label lives in Bento only. Labelling one with its row ticked
// posted to a conversation called "undefined" and put the labels back (a2975).
test("flow 35: a ticked Google Messages conversation takes a label and gives it back, from the inbox and from search", async ({ page }) => {
  const THREAD = "messages:c-rb42";
  const threadUrl = "/api/threads/" + encodeURIComponent(THREAD);
  const label = (await (await page.request.get("/api/labels")).json()).labels.find((l) => l.path === "organizations/Customers/Acme");
  const carries = async () => (await (await page.request.get(threadUrl)).json()).labels.some((l) => l.id === label.id);
  const posted = [];
  page.on("response", (r) => {
    const { pathname } = new URL(r.url());
    if (r.request().method() === "POST" && pathname.endsWith("/labels")) posted.push([decodeURIComponent(pathname), r.status()]);
  });
  const row = page.locator("li.bento-thread", { hasText: "see you then" });
  const openSearch = async () => {
    await openList(page);
    await page.fill("#search-input", "running late");
    await page.press("#search-input", "Enter");
    await expect(page.locator("li.bento-thread")).toHaveCount(1); // the inbox is gone: only the match is left
  };
  for (const open of [() => openList(page), openSearch]) {
    for (const wanted of [true, false]) {
      await open(); // a fresh page each time, so the removal also proves the label survived a reload
      posted.length = 0;
      await row.locator(".bento-thread__cb").check();
      await page.click('.bento-listbar__selactions button[aria-label="Labels"]');
      const tick = page.locator("#pick-" + label.id);
      await expect(tick).toBeChecked({ checked: !wanted });
      await tick.click();
      await page.locator("#label-picker-view").getByRole("button", { name: "Apply" }).click();
      await expect.poll(() => posted).toEqual([["/api/threads/" + THREAD + "/labels", 200]]);
      expect(await carries()).toBe(wanted);
      await expect(row.getByText("Acme")).toHaveCount(wanted ? 1 : 0);
    }
  }
});

// A message found by search is held as its preview only. Opening it left it that way, and Reply with no To, until a
// background job came round minutes later (a2978). The test stands in for the extension.
test("flow 38: a message Bento has only the preview of fills in as it is opened, and Reply waits for its To", async ({ page }) => {
  const ME = "test@example.com"; // his own mail names nobody to answer until its source is read
  const { version: v } = await (await page.request.get("/api/version")).json();
  const ext = async (path, data) => {
    const r = await (data ? page.request.post(path + "?v=" + v, { data }) : page.request.get(path + "?v=" + v));
    expect(r.ok()).toBe(true);
    return r.json();
  };
  const ingest = (id, subject) => ext("/api/ingest", { account: ME, source: "gmail", view: "search", messages: [{
    source_message_id: id, source_thread_id: id, from_name: "Me", from_address: ME, subject, snippet: "Only the first words", ts: 1_300_000_000 }] });
  const deliver = async (id, subject) => {
    let handed = [];
    await expect.poll(async () => { handed = (await (await page.request.get("/api/bodies/wanted?v=" + v)).json()).wanted || []; return handed.length; }, { timeout: 10_000 }).toBe(1);
    expect(handed[0].bodies.map((b) => b.message_id)).toEqual(["gmail:" + id]);
    await ext("/api/bodies/report", { account: ME, misses: [], bodies: [{ message_id: "gmail:" + id, eml:
      `From: Me <${ME}>\nTo: Ann <ann@example.com>\nSubject: ${subject}\nMessage-ID: <${id}@example.com>\n\nOnly the first words, then the wombat ledger.\n` }] });
  };
  const open = async (subject) => {
    await openList(page);
    await page.fill("#search-input", subject);
    await page.press("#search-input", "Enter");
    await page.locator("li.bento-thread", { hasText: subject }).click();
    await expect(page.locator("#detail-title")).toHaveText(subject);
    await page.click("#toggle-original");
  };
  await ingest("a2978a", "Quokkanote one");
  await ingest("a2978b", "Quokkanote two");

  await open("Quokkanote one");
  await expect(page.locator("#detail-content")).toContainText("Only the first words");
  await expect(page.locator("#detail-content")).not.toContainText("wombat ledger");
  await deliver("a2978a", "Quokkanote one");
  await expect(page.locator("#detail-content")).toContainText("wombat ledger", { timeout: 5_000 }); // without reopening it
  await expect(page.locator("#toggle-original")).toHaveAttribute("aria-pressed", "true");

  // Reply pressed before the text is in.
  await open("Quokkanote two");
  await page.locator("#detail-view").getByRole("button", { name: "Reply", exact: true }).first().click();
  await expect(page.locator("#bento-toast")).toContainText("Getting the rest of this message first.");
  await deliver("a2978b", "Quokkanote two");
  await expect(page.locator("#editor-to")).toHaveValue("ann@example.com");
});

test.describe("search while the list loads", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route
  const holdOn = async (page, match, answer) => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(match, async (route) => { await held; await (answer ? route.fulfill(answer) : route.continue()); });
    return release;
  };
  const isList = (url) => url.pathname === "/api/threads" && !url.searchParams.has("q");
  const isSearch = (url) => url.pathname === "/api/threads" && url.searchParams.has("q");
  test("flow 38: a search made while a reloaded page is still loading stays, and leaving it shows the inbox", async ({ page }) => {
    const rows = page.locator("li.bento-thread");
    const answered = (pathname) => page.waitForResponse((r) => new URL(r.url()).pathname === pathname);
    // The search comes before the inbox is asked for, then while its answer is on the way.
    for (const slow of [(url) => url.pathname === "/api/labels", isList]) {
      await openList(page);
      const releaseLoad = await holdOn(page, slow);
      const releaseSearch = await holdOn(page, isSearch);
      const loading = page.waitForRequest((r) => slow(new URL(r.url())));
      await page.reload({ waitUntil: "domcontentloaded" });
      await loading;
      await expect(rows.first()).toBeVisible(); // the last inbox, from the device cache
      await page.fill("#search-input", "running late");
      await page.press("#search-input", "Enter");
      const loaded = answered("/api/folders"); // the last thing a loading page asks for
      releaseLoad();
      await loaded;
      await expect(page.locator(".bento-status")).toHaveText("Searching…");
      releaseSearch();
      await expect(rows).toHaveCount(1);
      await expect(page.locator(".bento-search-header")).toContainText("running late");
      await expect(page.locator(".bento-listbar__refresh")).not.toHaveClass(/is-spinning/);
      const list = page.waitForResponse((r) => isList(new URL(r.url())));
      await page.click('button[aria-label="Clear search"]');
      await list;
      await expect.poll(() => total(page)).toBeGreaterThan(1);
      await expect(page.locator(".bento-listbar__refresh")).not.toHaveClass(/is-spinning/);
      await page.unrouteAll({ behavior: "wait" });
    }
  });

  test("flow 39: a search made while Refresh is running stays, and leaving it shows the inbox", async ({ page }) => {
    const rows = page.locator("li.bento-thread");
    const refresh = page.locator("#refresh-btn");
    const isPull = (url) => url.pathname === "/api/sync" && !url.searchParams.has("since");
    const pulled = { status: 200, contentType: "application/json",
      body: JSON.stringify({ synced: true, responded: true, connected: true }) };
    // The search comes while the browser is fetching new mail, then while the inbox is read again after it.
    for (const slow of [isPull, isList]) {
      await openList(page);
      if (slow !== isPull) await page.route(isPull, (route) => route.fulfill(pulled));
      const release = await holdOn(page, slow, slow === isPull ? pulled : null);
      const refreshing = page.waitForRequest((r) => slow(new URL(r.url())));
      await refresh.click();
      await refreshing;
      await page.fill("#search-input", "running late");
      await page.press("#search-input", "Enter");
      await expect(rows).toHaveCount(1);
      // What the refresh brought in may match the search too, so its results are read again.
      const reread = slow === isPull ? page.waitForResponse((r) => isSearch(new URL(r.url()))) : null;
      release();
      await reread;
      await expect(refresh).toBeEnabled();
      await expect(page.locator(".bento-search-header")).toContainText("running late");
      await expect(rows).toHaveCount(1);
      await expect(page.locator(".bento-listbar__refresh")).not.toHaveClass(/is-spinning/);
      const list = page.waitForResponse((r) => isList(new URL(r.url())));
      await page.click('button[aria-label="Clear search"]');
      await list;
      await expect.poll(() => total(page)).toBeGreaterThan(1);
      await expect(page.locator(".bento-listbar__refresh")).not.toHaveClass(/is-spinning/);
      await page.unrouteAll({ behavior: "wait" });
    }
  });
});

// A long conversation, read partway up. Redrawing one without putting the scroll back threw the reader to the oldest
// message in the live runs (a3041). The scroll is lost when the browser lays the pane out while it is half empty. This
// one doesn't by itself, so this makes it, by reading the pane's height as each message is taken out.
async function openLongChat(page, source) {
  async function openOnce() {
    await openList(page);
    await page.fill("#search-input", `${source}longchat`);
    await page.press("#search-input", "Enter");
    // The thread's own id, caught from the detail GET the open fires, so a test can name it in a held line.
    const detailAsked = page.waitForRequest(
      (r) => /^\/api\/threads\/[^/]+$/.test(new URL(r.url()).pathname) && r.method() === "GET", { timeout: 30_000 });
    await page.locator("li.bento-thread").filter({ hasText: /longchat/i }).first().click();
    await expect.poll(() => hidden(page, "#detail-view")).toBe(false);
    const threadId = decodeURIComponent(new URL((await detailAsked).url()).pathname.replace("/api/threads/", ""));
    const content = page.locator("#detail-content");
    const card = content.locator(".bento-msg").nth(20);
    await expect(card).toBeVisible();
    return { threadId, content, card };
  }

  let { threadId, content, card } = await openOnce();
  // Start from the same clean card every time, so this is safe to reopen on a server that already ran it (a CI
  // retry or a repeat reuses one DB): clear any reaction of ours left on the measured card from a past run (a3085).
  // Clear it through the server's own API, not the React menu: that menu opens then picks in two clicks, and a
  // background reread of the just-opened thread can rebuild the card between them -- closing the menu so the second
  // click never fires and the test hangs to its timeout (a3051). A queued reaction persists server-side but is not
  // pushed to an already-open thread, so re-open to show the clean card rather than wait on a repaint that never comes.
  if (await card.locator(".bento-reaction.is-mine").count()) {
    const emoji = (await card.locator(".bento-reaction.is-mine .bento-reaction__emoji").first().innerText()).trim();
    const detail = await (await page.request.get(`/api/threads/${encodeURIComponent(threadId)}`)).json();
    const m = (detail.messages || [])[20] || {}; // the detail's messages are the .bento-msg cards in order, so [20] is nth(20)
    const smid = String(m.message_id || "").replace((m.source || "") + ":", "");
    const resp = await page.request.post("/api/messenger/react", {
      headers: { "Content-Type": "application/json" },
      data: { thread_id: threadId, source_message_id: smid, emoji: emoji, remove: true },
    });
    expect(resp.ok(), `clearing ${emoji} on the measured card returned ${resp.status()}`).toBeTruthy();
    ({ threadId, content, card } = await openOnce()); // re-open: the fresh detail shows the measured card with the reaction gone
    await expect(card.locator(".bento-reaction.is-mine")).toHaveCount(0);
  }
  await content.evaluate((el) => {
    const remove = Element.prototype.remove;
    Element.prototype.remove = function () { remove.call(this); void el.scrollHeight; };
  });
  // Let fonts finish loading before we scroll and measure. A late font reflow under CI load changes the cards'
  // heights, which moves the card between readPartway and the "stayed in place" checks and flakes flows 40/41/42
  // (a3041). document.fonts.ready is a real signal, not a timed guess.
  await page.evaluate(() => document.fonts && document.fonts.ready);
  const readPartway = () => card.evaluate((el) => el.scrollIntoView({ block: "center" }));
  // Where the message sits on the screen is what he sees move, whatever the scroll offset says. Read after a frame
  // so layout is flushed and a scroll or reflow still in flight has landed before we measure -- deterministic, no poll.
  const top = () => card.evaluate((el) => new Promise((resolve) => {
    requestAnimationFrame(() => resolve(Math.round(el.getBoundingClientRect().top)));
  }));
  await readPartway();
  expect(await content.evaluate((el) => el.scrollTop)).toBeGreaterThan(500);
  return { card, top, before: await top(), readPartway, threadId };
}

for (const source of ["slack", "linkedin"]) {
  test(`flow 40: reacting partway up a long ${source} conversation leaves it where it was, refused or not (a3041)`, async ({ page }) => {
    const { card, top, before } = await openLongChat(page, source);
    const react = async (emoji) => {
      const answer = page.waitForResponse((r) => r.url().includes("/api/messenger/react"));
      await card.locator('.bento-msg__react button[aria-label="React"]').click();
      await card.locator(`button[aria-label="React ${emoji}"]`).click();
      return answer;
    };

    expect((await react("👍")).status()).toBe(200);
    await expect(card.locator(".bento-reaction.is-mine")).toContainText("👍");
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
    // Nor does the reread that follows a reaction move it.
    await page.waitForResponse((r) => r.url().includes("/api/actions/failures"));
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);

    // One the server refuses is taken back off, in place.
    await page.route("**/api/messenger/react", (route) =>
      route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "no" }) }));
    await react("😂");
    await expect(card.locator(".bento-reaction")).not.toContainText("😂");
    await expect(card.locator(".bento-reaction.is-mine")).toContainText("👍");
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
  });
}

// a3085: the held-actions banner ("what the site hasn't taken yet") sits above the scrolling message list,
// so its height is part of what holds the messages down. A background poll that adds or clears a held line
// must not move the conversation under a reader parked partway up. Timing-free: we drive the failures feed
// directly, so this fails deterministically without the renderHeld fix, at no particular CPU speed.
test.describe("the held-actions banner leaves a long conversation in place (a3085)", () => {
  test.use({ serviceWorkers: "block" }); // the worker's own GETs would slip past page.route (as in flows 41/42)
  for (const source of ["slack", "linkedin"]) {
    test(`flow 40h: the held-actions banner appearing then clearing leaves a long ${source} conversation where it was`, async ({ page }) => {
      let held = [];
      await page.route("**/api/actions/failures**", (route) => route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ cursor: String(Date.now()), held: held, failures: [] }) }));
      await page.route("**/api/messenger/react", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
      const { card, top, before, threadId } = await openLongChat(page, source);
      const bannerHeight = () => page.locator("#detail-held").evaluate((el) => (el.hidden ? 0 : Math.round(el.getBoundingClientRect().height)));
      const line = { thread_id: threadId, action: "react", emoji: "👍", reason: "waiting: the site hasn't taken it yet" };
      // Reacting starts the 3s watch that re-reads the failures feed, so the banner we control updates
      // promptly. The reaction stays on the measured card, below its top, and does not move it.
      await card.locator('.bento-msg__react button[aria-label="React"]').click();
      await card.locator('button[aria-label="React 👍"]').click();

      held = [line]; // the banner appears on the next poll
      await expect.poll(bannerHeight, { timeout: 25_000 }).toBeGreaterThan(0);
      expect(Math.abs((await top()) - before), "the banner appeared above the reader").toBeLessThanOrEqual(2);

      held = []; // and clears on the next poll
      await expect.poll(bannerHeight, { timeout: 25_000 }).toBe(0);
      expect(Math.abs((await top()) - before), "the banner cleared above the reader").toBeLessThanOrEqual(2);
    });
  }
});

// a3051: so did a send that failed, and Retry, Edit and Dismiss on it.
test.describe("a failed send in a long conversation", () => {
  test.use({ serviceWorkers: "block" }); // its own GETs would slip past page.route

  // The conversation, with the server's answers about sending in the test's hands.
  async function openWithFailures(page, source) {
    const chat = await openLongChat(page, source);
    const bubble = page.locator("#detail-content .bento-msg--pending");
    const drafts = async () => (await (await page.request.get("/api/drafts")).json()).drafts;
    return {
      ...chat, bubble, drafts,
      async send(words) {
        if (source === "slack") {
          await page.locator('#detail-view [aria-label="Reply"]').last().click();
          await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
          await page.fill("#editor-body", words);
          await page.click("#editor-send");
        } else {
          await page.getByRole("textbox", { name: "Message", exact: true }).fill(words);
          await page.keyboard.press("Enter");
        }
        await expect(bubble).toContainText("Sending…");
        await chat.readPartway(); // sending took him to the end; he reads on up
        // He reads on from here; the banner may have changed the pane's height since the chat was opened,
        // so re-anchor to where the card sits now (a3051/a3085). The inPlace checks below still catch any
        // move the failure, Retry, Dismiss or Edit causes from this point on.
        chat.before = await chat.top();
      },
      // The button is at the end and he is partway up, so it is pressed without bringing it into view.
      press: (name) => bubble.getByRole("button", { name }).evaluate((el) => el.click()),
      async inPlace(what) { expect(Math.abs((await chat.top()) - chat.before), what).toBeLessThanOrEqual(2); },
      /** Hold every try at sending until the returned function is called, then refuse it. */
      async refuseSends() {
        let refuse;
        const told = new Promise((resolve) => { refuse = resolve; });
        await page.unroute("**/api/drafts/*/arm");
        await page.route("**/api/drafts/*/arm", async (route) => {
          await told;
          await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "no" }) });
        });
        return refuse;
      },
    };
  }

  for (const source of ["slack", "linkedin"]) {
    test(`flow 41: a ${source} send that fails later, and Retry, Dismiss and Edit on it, leave the conversation where it was (a3051)`, async ({ page }) => {
      let failed = [];
      await page.route("**/api/sends/failures**", (route) => route.fulfill({
        status: 200, contentType: "application/json", body: JSON.stringify({ cursor: "c", failures: failed }) }));
      const chat = await openWithFailures(page, source);
      const sendAndFail = async (words) => {
        failed = [];
        await chat.send(words);
        let draft;
        await expect.poll(async () => { draft = (await chat.drafts()).find((d) => d.body === words); return draft && draft.state; }).toBe("queued");
        failed = [{ id: draft.id, source, thread_id: draft.thread_id, result: "the tab was closed", maybe_sent: false }];
        await expect(chat.bubble).toContainText("Not sent: the tab was closed");
        await chat.inPlace("the failure arrives");
        failed = [];
        return draft;
      };

      await sendAndFail("fails once");
      const refuse = await chat.refuseSends();
      await chat.press("Retry");
      await expect(chat.bubble).toContainText("Sending…");
      await chat.inPlace("Retry");
      refuse();
      await expect(chat.bubble).toContainText("Not sent");
      await chat.inPlace("the retry is refused");
      await chat.press("Dismiss");
      await expect(chat.bubble).toHaveCount(0);
      await chat.inPlace("Dismiss");
      await expect.poll(async () => (await chat.drafts()).filter((d) => d.body === "fails once").length).toBe(0);

      await page.unroute("**/api/drafts/*/arm");
      const draft = await sendAndFail("fails twice");
      await chat.press("Edit");
      await expect(chat.bubble).toHaveCount(0);
      await expect.poll(() => hidden(page, "#editor-view")).toBe(false);
      await expect(page.locator("#editor-body")).toHaveValue("fails twice");
      await chat.inPlace("Edit");
      await page.request.delete(`/api/drafts/${draft.id}`);
    });
  }

  test("flow 42: a send refused at once, and one that failed on another device, leave the conversation where it was (a3051)", async ({ page }) => {
    const chat = await openWithFailures(page, "linkedin");
    const refuse = await chat.refuseSends();
    await chat.send("refused at once");
    refuse();
    await expect(chat.bubble).toContainText("Not sent");
    await chat.inPlace("the send is refused");
    const mine = (await chat.drafts()).find((d) => d.body === "refused at once");

    const elsewhere = { ...mine, id: mine.id + 1000, body: "failed on the phone", result: "the tab was closed" };
    await page.route("**/api/drafts", (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ drafts: [elsewhere] }) }));
    await expect(chat.bubble.filter({ hasText: "failed on the phone" })).toContainText("Not sent: the tab was closed", { timeout: 45_000 });
    await chat.inPlace("the other device's failure arrives");
    await page.request.delete(`/api/drafts/${mine.id}`);
  });
});
