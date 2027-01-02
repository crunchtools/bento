// Bento web app — inbox list: thread list, category tabs, inbox brief (with its per-device prefs helpers). Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";


  // Phone = narrow viewport; the one breakpoint the responsive UI keys on (toolbar overflow, header,
  // brief-per-device). Live (re-evaluated per call) so a rotate/resize is reflected on next render.
  const PHONE_MAX_PX = 600;

  // Inbox-brief preferences (item 7), stored in the free-form settings under `inbox_brief`:
  //   show_desktop (default ON), show_phone (default OFF), collapsed (default ON).
  function briefPrefs() {
    const b = (appSettings && appSettings.inbox_brief) || {};
    return {
      desktop: b.show_desktop !== false,
      phone: b.show_phone === true,
      collapsed: b.collapsed !== false
    };
  }
  // Whether to show (and FETCH) the inbox brief on THIS device. When false we never call /api/brief.
  function briefEnabledHere() {
    const p = briefPrefs();
    return window.matchMedia("(max-width: " + PHONE_MAX_PX + "px)").matches ? p.phone : p.desktop;
  }

  // --- Thread list ---------------------------------------------------------

  function currentTitle() {
    if (selection.kind === "allinboxes") {
      return (nav.all_inboxes && nav.all_inboxes.label) || "All inboxes";
    }
    const account = (nav.accounts || []).find(function (a) {
      return a.address === selection.account;
    });
    const who = (account && (account.display_name || account.address)) || "Account";
    if (selection.kind === "label") {
      const l = labelsById.get(selection.id);
      return who + " · " + ((l && (l.name || l.path)) || "Label");
    }
    const f = account && (account.folders || []).find(function (x) {
      return x.id === selection.folder;
    });
    return who + " · " + ((f && f.label) || "Folder");
  }

  function renderEmptyState() {
    inboxRoot.textContent = "";

    const es = el("div", "pf-v6-c-empty-state");
    const content = el("div", "pf-v6-c-empty-state__content");

    // An empty inbox view (All inboxes, or an account's Inbox) most likely means "no mail
    // pulled yet": nudge the extension. Labels and the other folders are just empty.
    // Only when no account has ever been connected: an emptied inbox with accounts is inbox zero.
    const inboxView =
      selection.kind === "allinboxes" ||
      (selection.kind === "folder" && selection.folder === "inbox");
    const needsExtension = inboxView && !((nav && nav.accounts) || []).length;

    const titleWrap = el("div", "pf-v6-c-empty-state__title");
    titleWrap.appendChild(
      el("h2", "pf-v6-c-empty-state__title-text",
        needsExtension ? "Your inbox is empty" : inboxView ? "Inbox zero. Nothing left to file." : (currentTitle() + " is empty"))
    );
    content.appendChild(titleWrap);

    if (needsExtension) {
      content.appendChild(
        el("div", "pf-v6-c-empty-state__body",
          "Install the Bento Chrome extension, open a Gmail tab, and click the " +
            "extension's toolbar button to pull your mail in.")
      );
      const footer = el("div", "pf-v6-c-empty-state__footer");
      const actions = el("div", "pf-v6-c-empty-state__actions");
      const link = el("a", "pf-v6-c-button pf-m-primary", null);
      link.href = "/extension/";
      link.appendChild(el("span", "pf-v6-c-button__text", "Get the browser extension"));
      actions.appendChild(link);
      footer.appendChild(actions);
      content.appendChild(footer);
    } else {
      content.appendChild(
        el("div", "pf-v6-c-empty-state__body", "Nothing here yet.")
      );
    }

    es.appendChild(content);
    inboxRoot.appendChild(es);
  }

  // Small tag-glyph button that opens the label picker. Used on rows (editing a
  // whole thread) and in the detail (editing the thread's messages).
  function labelEditButton(ariaLabel, onClick, disabledReason) {
    const btn = el("button", "pf-v6-c-button pf-m-link pf-m-inline bento-label-edit");
    btn.type = "button";
    if (disabledReason) {
      // Bento labels are Gmail-backed; a source without labels (Messenger) greys the control with a reason
      // rather than opening the Gmail label picker on a row that can't carry a label (a2795 M23a).
      btn.disabled = true;
      btn.setAttribute("aria-label", disabledReason);
      btn.title = disabledReason;
    } else {
      btn.setAttribute("aria-label", ariaLabel);
      btn.addEventListener("click", onClick);
    }
    btn.appendChild(svgIcon("label"));
    btn.appendChild(el("span", "pf-v6-c-button__text", "Labels"));
    return btn;
  }

  // The From column text for a thread: its participants ("Alice, me, Bob"), with the message
  // count appended when a thread has more than one message. Falls back to the sender.
  function fromText(thread) {
    const parts = Array.isArray(thread.participants) ? thread.participants.slice() : [];
    let names = parts.join(", ");
    if (!names) {
      names = (thread.from_name || "").trim() || (thread.from_address || "").trim()
        || "(unknown sender)";
    }
    return names;
  }

  // An inert icon button for the hover action strip (archive/delete/read/snooze) — wired to do
  // nothing yet, but present so the row reads like Gmail. Stops propagation so it never opens
  // the thread.
  function hoverActionButton(glyph, ariaLabel) {
    const btn = el("button", "pf-v6-c-button pf-m-plain pf-m-small bento-rowaction");
    btn.type = "button";
    btn.setAttribute("aria-label", ariaLabel);
    btn.title = ariaLabel;
    if (glyph && glyph.nodeType) {
      btn.appendChild(glyph);
    } else {
      const g = el("span", "bento-icon", glyph);
      g.setAttribute("aria-hidden", "true");
      btn.appendChild(g);
    }
    btn.addEventListener("click", function (e) { e.stopPropagation(); });
    return btn;
  }

  // Overlay a sender's profile photo on a coloured-initial avatar. The initial stays underneath, so a
  // photo that fails to load (404 from /api/avatar, offline) simply reveals it again. Bento serves the
  // bytes, so we never hit Slack's CDN directly. No-op without an avatar_url (Gmail = initials).
  function addAvatarPhoto(av, avatarUrl) {
    if (!avatarUrl) return av;
    const img = el("img", "bento-avatar__img");
    // Messenger's photos are already Bento's own copies; the rest are fetched once and kept by the server.
    img.src = /^\/api\/media\?/.test(avatarUrl) ? avatarUrl : "/api/avatar?u=" + encodeURIComponent(avatarUrl);
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    img.addEventListener("error", function () { img.remove(); av.classList.remove("has-photo"); });
    av.classList.add("has-photo");
    av.appendChild(img);
    return av;
  }

  // The round avatar (mobile), a coloured initial from the first participant / sender, with the
  // sender's profile photo overlaid when one is known.
  function avatarFor(thread) {
    const label = fromText(thread);
    const initial = (label.replace(/^[^A-Za-z0-9]+/, "")[0] || "?").toUpperCase();
    const av = el("span", "bento-avatar", initial);
    av.style.backgroundColor = accountColor(thread.account);
    av.setAttribute("aria-hidden", "true");
    return addAvatarPhoto(av, thread.avatar_url);
  }

  // Say on a conversation's row what its site hasn't taken yet, as well as in the conversation: opening one that waits
  // to be marked unread reads it (a2908). Only this changes, so the row stays put under his pointer.
  function drawHeldOnRow(item, thread) {
    const body = item.querySelector(".bento-thread__body");
    const old = body.querySelector(".bento-thread__held");
    if (old) old.remove();
    const held = heldOn(thread);
    if (!held.lines.length) return;
    const waiting = el("span", "bento-thread__chip bento-thread__held", "Waiting for " + held.label);
    waiting.title = held.lines.join("\n");
    body.insertBefore(waiting, body.querySelector(".bento-thread__sep"));
  }

  // Build one Gmail-style list row for a thread. Desktop is a single dense line (checkbox,
  // star, account dot, From column, label chips, subject – snippet, right-aligned date that
  // becomes hover actions); the narrow layout switches to the two-line app style via CSS.
  function renderThreadRow(thread) {
    const unread = !!thread.unread;
    const item = el("li", "bento-thread" + (unread ? " is-unread" : " is-read"));
    item.setAttribute("role", "button");
    item.tabIndex = 0;
    item.setAttribute("aria-label", "Open thread: " + (thread.subject || "(no subject)"));

    // Leading controls: checkbox + a decorative star, then the account dot.
    const lead = el("div", "bento-thread__lead");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "bento-thread__cb";
    cb.setAttribute("aria-label", "Select");
    cb.checked = selectedIds.has(thread.thread_id);
    cb.addEventListener("click", function (e) { e.stopPropagation(); });
    cb.addEventListener("change", function () {
      if (cb.checked) selectedIds.add(thread.thread_id);
      else selectedIds.delete(thread.thread_id);
      item.classList.toggle("is-selected", cb.checked);
      syncToolbarSelection();
    });
    if (cb.checked) item.classList.add("is-selected");
    lead.appendChild(cb);
    const starred = !!thread.starred;
    const star = hoverActionButton(svgIcon(starred ? "star" : "starOutline"), starred ? "Unstar" : "Star");
    star.classList.add("bento-thread__star");
    if (starred) star.classList.add("is-on");
    star.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction("star", [thread.thread_id], !starred);
    });
    lead.appendChild(star);
    lead.appendChild(avatarFor(thread)); // shown on narrow only (CSS)
    const dot = accountDot(thread.account);
    if (dot) { dot.classList.add("bento-thread__dot"); lead.appendChild(dot); }
    item.appendChild(lead);

    // From column.
    const from = el("div", "bento-thread__from");
    from.appendChild(el("span", "bento-thread__names", fromText(thread)));
    const count = Number(thread.message_count) || 0;
    if (count > 1) from.appendChild(el("span", "bento-thread__count", String(count)));
    item.appendChild(from);

    // Body: label chips inline, then subject – snippet (single line, ellipsis).
    const body = el("div", "bento-thread__body");
    if (thread.labels && thread.labels.length) {
      const chips = labelChipRow(thread.labels);
      chips.classList.add("bento-thread__chips");
      body.appendChild(chips);
    }
    // Chat rows (Slack, Messages): title is the thread's root message (server-set `title`); a grey
    // chip shows the channel/DM ("#rhel-pm" / "DM" / "Group DM"); the snippet is prefixed with the
    // latest sender. Gmail rows are unchanged (subject as title, no chip, no sender prefix).
    const isChat = bentoIsChatSource(thread.source) || thread.chip != null;
    const titleText = (isChat && thread.title) ? thread.title : (thread.subject || "(no subject)");
    body.appendChild(el("span", "bento-thread__subject", titleText));
    if (isChat && thread.chip) {
      body.appendChild(el("span", "bento-thread__chip", thread.chip));
    }
    if (thread.snippet) {
      body.appendChild(el("span", "bento-thread__sep", " – "));
      const snip = (isChat && thread.from_name)
        ? thread.from_name + ": " + thread.snippet
        : thread.snippet;
      body.appendChild(el("span", "bento-thread__snippet", snip));
    }
    item.appendChild(body);
    drawHeldOnRow(item, thread);

    // Trailing: date (default) and hover actions (archive/delete/read/snooze + labels).
    const end = el("div", "bento-thread__end");
    end.appendChild(
      thread.snoozed_until
        ? el("span", "bento-thread__date bento-thread__date--snoozed", snoozeWhenText(new Date(thread.snoozed_until)))
        : el("span", "bento-thread__date",
          formatListDate(thread.timestamp, thread.date || thread.last_received))
    );
    const actions = el("div", "bento-thread__actions");
    const archiveBtn = hoverActionButton(svgIcon("archive"), "Archive");
    archiveBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction("archive", [thread.thread_id]);
    });
    actions.appendChild(archiveBtn);
    const deleteBtn = hoverActionButton(svgIcon("delete"),
      thread.source === "messages" ? bentoDeleteControl("messages", bentoMirrorOn("messages", appSettings)).label : "Delete");
    deleteBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction("trash", [thread.thread_id]);
    });
    actions.appendChild(deleteBtn);
    const readBtn = hoverActionButton(
      svgIcon(unread ? "unread" : "read"), unread ? "Mark as read" : "Mark as unread"
    );
    readBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      doThreadAction(unread ? "read" : "unread", [thread.thread_id]);
    });
    actions.appendChild(readBtn);
    const snoozeBtn = hoverActionButton(svgIcon("snooze"), "Snooze");
    snoozeBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      openSnoozePicker([thread.thread_id]);
    });
    actions.appendChild(snoozeBtn);
    const editBtn = labelEditButton(
      "Edit labels on thread: " + (thread.subject || "(no subject)"),
      function (e) {
        e.stopPropagation();
        openLabelPickerForThreadRow(thread, e.currentTarget || (e.target && e.target.closest("button")));
      },
      bentoCapability(thread.source, "label").reason
    );
    actions.appendChild(editBtn);
    end.appendChild(actions);
    item.appendChild(end);

    const open = function () { openThread(thread.thread_id); };
    item.addEventListener("click", function (e) {
      // Ignore clicks on interactive children (checkbox, star, actions); only the row opens.
      if (e.target.closest("button, input") && e.target.closest("button, input") !== item) return;
      open();
    });
    item.addEventListener("keydown", function (e) {
      if (e.target !== item) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
    attachSwipe(item, thread);

    return item;
  }

  // Phone swipe-to-act on a list row (Gmail's default). A horizontal drag past a threshold runs the
  // per-direction action (archive / delete / mark read / none) through the SAME undoable path as the
  // toolbar, so it gets the undo toast. A mostly-vertical drag is left to the scroller. No-op without
  // touch (desktop never fires these). Direction→action resolves via BentoKeymap.swipeAction.
  function attachSwipe(item, thread) {
    let x0 = 0, y0 = 0, dx = 0, active = false, decided = false;
    item.addEventListener("touchstart", function (e) {
      if (e.touches.length !== 1) { active = false; return; }
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0;
      active = true; decided = false;
    }, { passive: true });
    item.addEventListener("touchmove", function (e) {
      if (!active) return;
      dx = e.touches[0].clientX - x0;
      const dy = e.touches[0].clientY - y0;
      if (!decided) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dy) >= Math.abs(dx)) { active = false; return; } // vertical: let it scroll
        decided = true;
      }
      e.preventDefault(); // horizontal swipe owns the gesture
      item.style.transform = "translateX(" + dx + "px)";
      item.classList.add("is-swiping");
      item.classList.toggle("swipe-left", dx < 0);
      item.classList.toggle("swipe-right", dx > 0);
    }, { passive: false });
    function endSwipe() {
      if (!decided) { active = false; return; }
      active = false; decided = false;
      item.classList.remove("is-swiping", "swipe-left", "swipe-right");
      item.style.transform = "";
      const threshold = Math.max(60, item.offsetWidth * 0.25);
      if (Math.abs(dx) < threshold) return; // not far enough: snapped back above
      const action = window.BentoKeymap.swipeAction(dx < 0 ? "left" : "right",
        (appSettings && appSettings.swipe) || null);
      if (action === "none") return;
      if (action === "moveto") { doMoveTo([thread.thread_id]); return; } // opens the picker, then archives
      doThreadAction(action, [thread.thread_id]); // archive | trash | read — all undoable
    }
    item.addEventListener("touchend", endSwipe, { passive: true });
    item.addEventListener("touchcancel", function () {
      active = false; decided = false;
      item.classList.remove("is-swiping", "swipe-left", "swipe-right");
      item.style.transform = "";
    }, { passive: true });
  }

  // --- Inbox category tabs (Primary / Social / Promotions / Updates / Forums) ---------
  // Gmail's inbox categories, captured by the sweep as reserved labels and surfaced per thread
  // as `categories` tokens. Shown as tabs only in an inbox view, and only when the scrape has
  // actually seen categories; filtering is purely local, like paging.
  const CATEGORY_TABS = [
    { token: "primary", label: "Primary" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "social", label: "Social" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "promotions", label: "Promotions" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "updates", label: "Updates" }, // gatehouse: allow-secret -- UI tab id, not a credential
    { token: "forums", label: "Forums" }, // gatehouse: allow-secret -- UI tab id, not a credential
  ];
  let categoryTab = "primary";

  function threadCategories(t) {
    return Array.isArray(t.categories) ? t.categories : [];
  }
  // Non-primary category tokens present across the loaded inbox (drives which tabs to show).
  function presentCategories() {
    const present = new Set();
    allThreads.forEach(function (t) {
      threadCategories(t).forEach(function (c) { present.add(c); });
    });
    return present;
  }
  // The non-primary category tokens that are actual Gmail tabs. Primary and Purchases are not in here:
  // Primary is the tab a thread falls to, and Purchases has no tab in Gmail (a purchase shows on
  // Primary), so neither pulls a thread off Primary.
  const TAB_CATEGORIES = ["social", "promotions", "updates", "forums"];
  function categoryMatches(t, token) {
    const cats = threadCategories(t);
    // A named tab = the thread carries that token. Primary = it carries the explicit primary marker OR
    // none of the tab categories (uncategorised, or purchase-only, mail falls to Primary like Gmail).
    if (token !== "primary") return cats.indexOf(token) >= 0;
    return cats.indexOf("primary") >= 0 || !cats.some(function (c) { return TAB_CATEGORIES.indexOf(c) >= 0; });
  }

  function renderCategoryTabs(present) {
    const tabs = el("div", "bento-cattabs");
    tabs.setAttribute("role", "tablist");
    CATEGORY_TABS.forEach(function (tab) {
      if (tab.token !== "primary" && !present.has(tab.token)) return;
      const b = el(
        "button",
        "bento-cattab" + (categoryTab === tab.token ? " is-active" : ""),
        tab.label
      );
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(categoryTab === tab.token));
      b.addEventListener("click", function () {
        categoryTab = tab.token;
        pageIndex = 0;
        selectedIds.clear();
        applyCurrentView();
      });
      tabs.appendChild(b);
    });
    return tabs;
  }

  // --- Inbox brief (model) ------------------------------------------------------------
  // A "what needs me today" brief across accounts, shown at the top of All inboxes. Cached on
  // the server; generated on demand (a button, not auto, so it doesn't spend on every load).
  let inboxBrief = null; // { groups:[{provider,label,content}], created_at } or null until loaded

  // Light, safe plaintext cleanup of the model's markdown-ish lines (no innerHTML, ever).
  function briefLineText(line) {
    return line
      .replace(/\*\*/g, "")
      .replace(/^\s*#+\s*/, "")
      .replace(/^\s*[-*]\s+/, "• ");
  }

  // One-line teaser from brief content: first meaningful line, cleaned and clamped.
  function briefOneLine(content) {
    const lines = String(content || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const t = briefLineText(lines[i]).replace(/^•\s*/, "").trim();
      if (t) return t.length > 80 ? t.slice(0, 79) + "…" : t;
    }
    return "";
  }

  // Normalize a /api/brief response into provider sections, work first, dropping any that are empty.
  // Accepts the two-group shape ({groups:[{provider,content}]}) and the older single-string shape
  // ({content}), which is treated as the Work group so an older server still renders.
  function briefGroups(res) {
    if (!res) return [];
    const labelFor = function (p) { return p === "personal" ? "Personal" : "Work"; };
    let raw = [];
    if (Array.isArray(res.groups)) {
      raw = res.groups.map(function (g) {
        const provider = g.provider === "personal" ? "personal" : "work";
        return { provider: provider, label: g.label || labelFor(provider), content: g.content || "" };
      });
    } else if (res.content) {
      raw = [{ provider: "work", label: "Work", content: res.content }];
    }
    raw = raw.filter(function (g) { return String(g.content || "").trim(); });
    raw.sort(function (a, b) {
      return (a.provider === "work" ? 0 : 1) - (b.provider === "work" ? 0 : 1);
    });
    return raw;
  }

  // The brief sections to show for the current selection: both in All inboxes; only the matching
  // provider's section in a single-account view (personal → the Personal group, else Work).
  function briefVisibleGroups() {
    const groups = (inboxBrief && inboxBrief.groups) || [];
    if (selection.kind === "allinboxes") return groups;
    const want = accountProvider(selection.account) === "openrouter" ? "personal" : "work";
    return groups.filter(function (g) { return g.provider === want; });
  }

  // The inbox brief as a compact, collapsible one-line bar ("Brief · <teaser> ▸"), never a big card.
  // Tap to expand into the full brief with a Refresh/Brief-me affordance. Initial state follows the
  // "Collapsed by default" setting until the user toggles it this session.
  function renderBriefBar() {
    const prefs = briefPrefs();
    // Persisted per device (localStorage via uiState); falls back to the "collapsed by default" setting.
    const stored = uiState.briefExpanded;
    const expanded = (stored === true || stored === false) ? stored : !prefs.collapsed;
    const wrap = el("div", "bento-briefbar" + (expanded ? " is-open" : ""));

    const briefBar = el("button", "bento-briefbar__bar");
    briefBar.type = "button";
    briefBar.setAttribute("aria-expanded", String(expanded));
    briefBar.appendChild(el("span", "bento-briefbar__label", "Brief"));
    briefBar.appendChild(el("span", "bento-briefbar__sep", "·"));
    const groups = briefVisibleGroups();
    const hasBrief = groups.length > 0;
    const teaser = hasBrief ? (briefOneLine(groups[0].content) || "Ready")
      : "Summarize what needs you today";
    briefBar.appendChild(el("span", "bento-briefbar__teaser", teaser));
    briefBar.appendChild(svgIcon(expanded ? "prev" : "next", "bento-briefbar__caret"));
    briefBar.addEventListener("click", function () {
      uiState.briefExpanded = !expanded;
      persistUiState();
      applyCurrentView();
    });
    wrap.appendChild(briefBar);

    if (expanded) wrap.appendChild(renderBriefBody(groups));
    return wrap;
  }

  // The expanded brief panel: one labelled section per provider group (Work, then Personal). The label
  // only shows when more than one section is present, so a single-provider view reads clean. An empty
  // group is never passed here (briefGroups drops it), so there's never an empty Personal heading.
  function renderBriefBody(groups) {
    const body = el("div", "bento-briefbar__panel");
    const hasBrief = groups && groups.length > 0;
    const refresh = el("button", "pf-v6-c-button pf-m-link pf-m-small bento-briefbar__refresh");
    refresh.type = "button";
    refresh.textContent = hasBrief ? "Refresh" : "Brief me";
    refresh.addEventListener("click", function (e) { e.stopPropagation(); generateBrief(); });
    if (hasBrief) {
      const multi = groups.length > 1;
      groups.forEach(function (g) {
        if (multi) body.appendChild(el("div", "bento-brief__section-label", g.label));
        g.content.split("\n").forEach(function (line) {
          const t = briefLineText(line);
          body.appendChild(el("div", "bento-brief__line" + (t ? "" : " is-gap"), t));
        });
      });
      if (inboxBrief && inboxBrief.created_at) {
        body.appendChild(el("div", "bento-brief__meta", "Updated " + lastSyncedLabel(inboxBrief.created_at)));
      }
    } else {
      body.appendChild(el("div", "bento-brief__empty", "Summarize what needs you today across all accounts."));
    }
    body.appendChild(refresh);
    return body;
  }

  async function generateBrief() {
    showToast("Summarizing your inbox…", "success");
    try {
      const res = await postJSON("/api/brief", {});
      const groups = briefGroups(res);
      if (groups.length) {
        inboxBrief = { groups: groups, created_at: res && res.created_at };
      } else {
        showToast("Inbox brief needs the model configured.", "danger");
      }
    } catch (err) {
      showToast("Couldn't generate the brief.", "danger");
    }
    applyCurrentView();
  }

  // Load the cached brief (if any) when showing All inboxes, so it appears without a round of
  // generation. Best-effort; leaves the card's "Brief me" affordance when none is cached.
  async function loadCachedBrief() {
    try {
      const res = await getJSON("/api/brief");
      const groups = briefGroups(res);
      inboxBrief = groups.length ? { groups: groups, created_at: res && res.created_at } : null;
    } catch (err) {
      console.warn("Bento: loading inbox brief failed", err);
      inboxBrief = null;
    }
  }

  // Replace the shown results and rebuild the shown-id set in step, so Load more can dedup against a Set instead of
  // rescanning the whole list each page.
  function showSearchResults(list) {
    searchResults = list;
    searchShownIds = new Set(list.map(function (t) { return t.thread_id; }));
  }

  // Read the first ``searchWanted`` results again, from the top: matches the platforms found meanwhile go first, so
  // asking only for the rows after the ones on screen would miss some and repeat others (a2988). False when the
  // answer wasn't used, because the search was left or a later read is already on screen.
  async function readSearchResults(q, seq) {
    const mine = ++searchReadSeq;
    const requestedAt = Date.now();
    let threads = [];
    let total = 0;
    while (threads.length < searchWanted) {
      // The server gives at most 1000 rows at a time.
      const payload = await getJSON("/api/threads?limit=" + Math.min(searchWanted - threads.length, 1000)
        + "&offset=" + threads.length + "&q=" + encodeURIComponent(q));
      if (seq !== loadSeq || mine < searchShownSeq) return false;
      const rows = (payload && payload.threads) || [];
      if (!rows.length) break;
      rows.forEach(function (r) { threads.push(r); }); // in place: a fresh concat would copy the prefix each round
      total = payload.total;
      if (threads.length >= total) break;
    }
    searchShownSeq = mine;
    searchUnloaded = Math.max(0, total - threads.length);
    showSearchResults(withUnsettledActions(threads, requestedAt));
    return true;
  }

  // What Refresh does to a search on screen: it stays, its results are read again for what the refresh brought in,
  // and the list is read when he leaves it (a3006).
  async function refreshSearch() {
    listReloading = true;
    const seq = loadSeq;
    try {
      if (await readSearchResults(searchQuery, seq)) applyCurrentView();
    } catch (err) {
      if (seq !== loadSeq) return;
      console.warn("Bento: rereading the search failed", err && err.name);
      showToast("Couldn't refresh the search results.", "danger"); // the ones already there stand
    }
  }

  // One more page, read from the last offset and appended — not the whole prefix re-read from the top, which would
  // make paging quadratic. The top re-read (for matches found meanwhile, a2988) is the platform poll's / refreshSearch's
  // job, and it can land between this read and its commit, re-sorting the list (an older platform hit going on top).
  // So we key off loadSeq only (the search's identity, not the from-top read's seq) and append by thread id, skipping
  // any row already shown — a shifted window can neither duplicate nor drop a row, and searchLoadingMore always clears.
  async function loadMoreResults() {
    if (searchLoadingMore) return;
    const seq = loadSeq;
    const requestedAt = Date.now();
    searchLoadingMore = true;
    searchWanted += SEARCH_PAGE;
    applyCurrentView();
    try {
      const from = searchResults.length;
      let added = [];
      let total = from;
      while (added.length < SEARCH_PAGE) {
        // The server gives at most 1000 rows at a time.
        const payload = await getJSON("/api/threads?limit=" + Math.min(SEARCH_PAGE - added.length, 1000)
          + "&offset=" + (from + added.length) + "&q=" + encodeURIComponent(searchQuery));
        if (seq !== loadSeq) return; // a newer search or clearSearch took over (which resets searchLoadingMore)
        const rows = (payload && payload.threads) || [];
        total = payload.total;
        if (!rows.length) break;
        rows.forEach(function (r) { added.push(r); }); // in place, as below: no whole-list copy per page
        if (from + added.length >= total) break;
      }
      if (seq !== loadSeq) return;
      // Append in place and grow the shown-id set in the same pass: searchResults.concat(fresh) would copy the whole
      // (growing) list on every Load more, making paging quadratic (gatehouse r5120736724).
      withUnsettledActions(added, requestedAt).forEach(function (t) {
        if (searchShownIds.has(t.thread_id)) return; // a re-sort can re-serve a shown row; skip it, never a duplicate
        searchResults.push(t);
        searchShownIds.add(t.thread_id);
      });
      searchUnloaded = Math.max(0, total - searchResults.length);
    } catch (err) {
      if (seq !== loadSeq) return;
      console.warn("Bento: loading more search results failed", err && err.name);
      searchWanted -= SEARCH_PAGE;
      showToast("Couldn't load more results.", "danger");
    }
    if (seq !== loadSeq) return; // a newer search or view has its own state
    searchLoadingMore = false;
    applyCurrentView();
  }

  // Run a server-side search of ALL stored mail (Enter in the box). Replaces the list until cleared.
  // ``again`` re-reads the search on screen after an action, keeping as many results as were loaded.
  async function runSearch(again) {
    const q = searchInput.value.trim();
    if (!q) { clearSearch(); return; }
    if (!again || q !== searchQuery) searchWanted = SEARCH_PAGE;
    searchLoadingMore = false;
    searchMode = true;
    searchQuery = q;
    pageIndex = 0;
    cursorIndex = -1;
    selectedIds.clear();
    searchPending = true;
    renderSidebar(); // drop the nav highlight while searching
    renderSearchView();
    const seq = ++loadSeq;
    // A fresh search drops any prior strip; the platform search below fills it once it has a submit set.
    searchStripRows = [];
    searchStripMeta = { done: false, atDeadline: false };
    try {
      await readSearchResults(q, seq);
      if (seq !== loadSeq) return;
      searchPending = false;
      applyCurrentView();
    } catch (err) {
      if (seq !== loadSeq) return;
      searchPending = false;
      showSearchResults([]);
      searchUnloaded = 0;
      inboxRoot.textContent = "";
      showError("Couldn't run the search.");
      return; // stored-hit search failed (offline): don't start a platform search on top of the error
    }
    // In parallel with the stored hits: ask every account whose SOURCE can search its own web history to
    // run the same phrase, and fold older hits in as each reports. Guarded by `seq`, so a newer search or
    // clearSearch (both bump loadSeq) stops it. No searchable account -> nothing submitted, stored hits stand.
    startPlatformSearch(q, seq).catch(function (e) { console.warn("Bento: platform search failed to start", e); });
  }

  // Load the source declarations (GET /api/sources) that the platform-search submit set and the capability-gated
  // controls read. Seeds from the per-device UI-state cache at once (correct on reload), then refreshes; a failed
  // read keeps that cached seed as the fallback. Either way it opens sourcesReadGate, so a search waiting on the
  // declarations proceeds (a2871), and repaints on success so capability-gated controls fill in. Fire-and-forget
  // from app-shell init -- it never gates first render.
  async function loadSourceDeclarations() {
    BENTO_SOURCES = uiState.sources || {};
    try {
      const doc = await getJSON("/api/sources");
      const byId = {};
      ((doc && doc.sources) || []).forEach(function (s) { if (s && s.id) byId[s.id] = s; });
      BENTO_SOURCES = byId;
      uiState.sources = byId;
      persistUiState();
      sourcesReadGate.settle(); // declarations are in: a platform search waiting on them can proceed
      applyCurrentView(); // capability-gated controls fill in now the declarations are in
    } catch (e) {
      console.warn("Bento: loading source declarations failed", e); // the cached seed stands as the fallback
      sourcesReadGate.settle(); // still open the gate so a waiting search proceeds on the cached declarations
    }
  }

  // Submit the phrase to each searchable account and drive the poll/merge loop (a2871). Descriptor-driven:
  // the submit set is bentoSearchableAccounts off the loaded declarations, never a source name.
  async function startPlatformSearch(q, seq) {
    // Startup reads the enabled accounts and the source declarations AFTER the inbox is shown (app-shell init), so a
    // search fired in that gap would compute an empty submit set and quietly search nothing (a2871 follow-up). Wait
    // for the first read of each to settle -- this gates only the platform search, never first render -- then decide.
    await accountsReadGate.promise;
    await sourcesReadGate.promise;
    // A first accounts read that failed left the set empty and swallowed its error; read once more now rather than
    // silently searching nothing. A failed sources read keeps the cached declarations (BENTO_SOURCES) as its fallback.
    if (!accountsReadOk) await loadAccountPrefs();
    if (seq !== loadSeq) return; // a newer search or clearSearch took over while we waited
    // Repaint now the two values are in: the "can't be searched on the web" notice reads the same accounts and
    // sources, so it shows from here even when nothing can be web-searched and no strip follows (a2871 follow-up).
    applyCurrentView();
    const submitted = bentoSearchableAccounts(enabledAccounts, BENTO_SOURCES);
    if (!submitted.length) return; // no source can search its own history here -> stored hits only
    // bentoRunPlatformSearch submits the searches (waiting, but bounded, so a status read can't beat them and
    // a stalled submit can't hang) then drives the poll/merge. `queued:false` (the server's bound) is ignored
    // -- that account just never shows in the status and its source row settles at the deadline.
    bentoRunPlatformSearch({
      query: q,
      submitted: submitted,
      sources: BENTO_SOURCES,
      seq: seq,
      currentSeq: function () { return loadSeq; },
      submit: function (a) { return postJSON("/api/search", { account: a.address, query: q }).catch(function (e) { void e; }); },
      submitWaitMs: 5000,
      getStatus: function (query) { return getJSON("/api/search/status?q=" + encodeURIComponent(query)); },
      refreshThreads: async function () {
        // Re-read the stored search so platform hits ingested server-side this tick merge in; the server owns
        // the row merge, so this is a plain re-fetch, not a client-side splice. Resolve true only when the read
        // actually applied: a failed read (throws) or one superseded by a newer from-top read (false) leaves
        // the merge pending so the loop retries it, instead of swallowing the error and losing the hit.
        try { return await readSearchResults(q, seq); } catch (e) { void e; return false; }
      },
      renderStrip: function (rows, meta) { searchStripRows = rows; searchStripMeta = meta; applyCurrentView(); },
      sleep: function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); },
      now: function () { return Date.now(); },
      intervalMs: 1500,
      deadlineMs: 90000,
      runningMs: 330000, // past the worker's 2 minutes of asking a busy tab, a last search there, and those ahead of it
    });
  }

  // Leave search mode and return to the current nav view (allThreads is still loaded).
  function clearSearch() {
    searchMode = false;
    showSearchResults([]);
    searchQuery = "";
    searchInput.value = "";
    pageIndex = 0;
    // Bump the load token so any in-flight platform-search poll (and stored fetch) sees seq != loadSeq
    // and stops the moment search is left (a2871); also drop the strip model.
    ++loadSeq;
    searchStripRows = [];
    searchStripMeta = { done: false, atDeadline: false };
    renderSidebar(); // restore the nav highlight
    if (!listReloading) { applyCurrentView(); return; }
    // The search came before the list was read, or the list changed meanwhile. What waits behind the pill is in it.
    if (heldNewRows.length) { heldNewRows = []; renderNewPill(); }
    loadThreads();
  }

  // The "Search results for …" header with a clear (×) button, shown above server-search results.
  function renderSearchHeader(count) {
    const header = el("div", "bento-search-header");
    header.appendChild(el("span", "bento-search-header__text",
      "Search results for “" + searchQuery + "” (" + count + ")"));
    const clear = el("button", "bento-search-header__clear");
    clear.type = "button";
    clear.setAttribute("aria-label", "Clear search");
    clear.textContent = "×";
    clear.addEventListener("click", clearSearch);
    header.appendChild(clear);
    return header;
  }

  // Why a source couldn't be searched and what to do about it, by the worker's reason (a2927). An extension from
  // before reasons only ever reported a busy tab. None may say to reload: that can end the one paired Google
  // Messages session (a2943).
  const SEARCH_UNASKED_WORDS = {
    busy: ["ask", "it was busy. Search again in a minute."],
    no_tab: ["search", "it isn't open in a browser tab. Open it and search again."],
    asleep: ["search", "its tab is asleep in Chrome. Click that tab once and search again."],
    no_answer: ["search", "its tab didn't answer. Click that tab once and search again."],
    failed: ["search", "the search didn't work on its page. Search again in a minute."],
  };

  // The conversations a source lists as matches but Bento couldn't check, each a link to it there (a2968). Bento never
  // opens an unread one itself, as that would mark it read; following the link is Scott's own choice.
  function renderUnchecked(row) {
    const one = row.unchecked.length === 1;
    const line = el("div", "bento-search-strip__unchecked", row.label + " lists "
      + (one ? "this conversation as a match" : "these conversations as matches") + ", but Bento didn't check "
      + (one ? "it: " : "them: "));
    row.unchecked.forEach(function (c, i) {
      const link = el("a", "", c.name + (c.unread ? " (unread)" : ""));
      link.href = c.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      if (i) line.appendChild(el("span", "", ", "));
      line.appendChild(link);
    });
    return line;
  }

  // The per-source "searching…" strip, built from the descriptor-driven model (searchStripRows). A row
  // spins while its source is queued/running, settles to a done marker with its hit count once the source
  // reports, and shows a muted "couldn't reach" rather than spinning forever past the deadline. Labels are
  // descriptor labels, never a source name (a2871). Null when no platform search is in flight.
  function renderSearchStatusStrip() {
    // Chat sources with stored history but no web search (Google Messages, a2943): a plain notice, shown
    // whether or not a platform search is in flight -- so it stands even when no other source can be searched.
    const notices = bentoNoWebSearchNotices(enabledAccounts, BENTO_SOURCES);
    if (!searchStripRows.length && !notices.length) return null;
    const strip = el("div", "bento-search-strip");
    strip.setAttribute("role", "status");
    strip.setAttribute("aria-live", "polite");
    searchStripRows.forEach(function (row) {
      const r = el("div", "bento-search-strip__row bento-search-strip__row--" + row.state);
      if (row.state === "running") {
        r.appendChild(el("span", "bento-spinner"));
        r.appendChild(el("span", "bento-search-strip__label", "Searching " + row.label + "…"));
      } else if (row.state === "unreachable") {
        r.appendChild(el("span", "bento-search-strip__dot"));
        r.appendChild(el("span", "bento-search-strip__label", "Couldn't reach " + row.label));
      } else if (row.state === "unasked") { // never searched, so no count may stand for it (a2923)
        const words = SEARCH_UNASKED_WORDS[row.reason] || SEARCH_UNASKED_WORDS.busy;
        r.appendChild(el("span", "bento-search-strip__dot"));
        r.appendChild(el("span", "bento-search-strip__label",
          "Couldn't " + words[0] + " " + row.label + ": " + words[1]
          + (row.found > 0 ? " · " + row.found + " found" : "")));
      } else { // done: a settled marker and, when it found older hits, how many it folded in
        r.appendChild(el("span", "bento-search-strip__dot"));
        r.appendChild(el("span", "bento-search-strip__label",
          row.label + (row.found > 0 ? " · " + row.found + " found" : "")
          + (row.unchecked ? " · " + row.unchecked.length + " not checked" : "")));
      }
      strip.appendChild(r);
    });
    searchStripRows.forEach(function (row) { if (row.unchecked) strip.appendChild(renderUnchecked(row)); });
    // A source with stored history but no web search: say so plainly, never "Couldn't search" -- its stored
    // messages already match in Bento's own search, so there is nothing wrong to report (a2943).
    notices.forEach(function (n) {
      const r = el("div", "bento-search-strip__row bento-search-strip__row--stored-only");
      r.appendChild(el("span", "bento-search-strip__dot"));
      r.appendChild(el("span", "bento-search-strip__label",
        n.label + " can't be searched on the web; showing stored messages"));
      strip.appendChild(r);
    });
    // Clear end state: the platform search settled and added nothing older beyond the stored hits. Only say
    // it when EVERY source actually ran and reported done -- with a source unasked, unreachable or not all checked Bento
    // can't claim there are no older matches, it simply doesn't know (a2923).
    const totalFound = searchStripRows.reduce(function (n, row) { return n + (row.found || 0); }, 0);
    const allRan = searchStripRows.every(function (row) { return row.state === "done" && !row.unchecked; });
    if (searchStripMeta.done && allRan && totalFound === 0) {
      strip.appendChild(el("div", "bento-search-strip__end", "No older matches."));
    }
    return strip;
  }

  // Render server-search results: no client filter, no category tabs, just the header, the list and "Load more".
  function renderSearchView() {
    if (searchPending) { // whatever redraws the list meanwhile must not say that nothing matches
      inboxRoot.textContent = "";
      inboxRoot.appendChild(el("div", "bento-status", "Searching…"));
      return;
    }
    filteredThreads = searchResults;
    pageThreads = searchResults; // one growing list: "Load more" adds to it, and there are no pages to turn
    inboxRoot.textContent = "";
    inboxRoot.appendChild(renderSearchHeader(searchResults.length + searchUnloaded));
    // The platform-search strip sits under the header and survives each merge re-render (it reads the
    // shared strip model, repainted by the poll), so it shows even while there are no stored hits yet.
    const strip = renderSearchStatusStrip();
    if (strip) inboxRoot.appendChild(strip);
    if (filteredThreads.length === 0) {
      inboxRoot.appendChild(el("div", "bento-status", "No mail matches “" + searchQuery + "”."));
      return;
    }
    inboxRoot.appendChild(renderListToolbar());
    const ul = el("ul", "pf-v6-c-data-list pf-m-compact bento-list");
    ul.setAttribute("role", "list");
    ul.setAttribute("aria-label", "Search results");
    pageThreads.forEach(function (t) { ul.appendChild(renderThreadRow(t)); });
    inboxRoot.appendChild(ul);
    if (searchUnloaded > 0) inboxRoot.appendChild(renderLoadMore());
    reapplyCursor();
  }

  function renderLoadMore() {
    const wrap = el("div", "bento-load-more");
    const btn = el("button", "pf-v6-c-button pf-m-link pf-m-small");
    btn.type = "button";
    btn.disabled = searchLoadingMore;
    btn.appendChild(el("span", "pf-v6-c-button__text",
      searchLoadingMore ? "Loading…" : "Load more (" + searchUnloaded + ")"));
    btn.addEventListener("click", loadMoreResults);
    wrap.appendChild(btn);
    return wrap;
  }

  // Render allThreads through the search filter, then the category tab, one page at a time.
  // Render the list, then mirror the view (selection + page) into the hash so back/reload restore it.
  function applyCurrentView() {
    renderCurrentView();
    syncListHash();
    // Fresh list data just landed; re-sync an open label picker's ticks against it (a2923). A no-op when the
    // picker is hidden (the common case), so this costs nothing until one is open over the list.
    refreshPickerTicks();
  }

  function renderCurrentView() {
    if (searchMode) { renderSearchView(); return; }
    const q = searchInput.value.trim().toLowerCase();
    let list = q
      ? allThreads.filter(function (t) {
          const labelText = (t.labels || [])
            .map(function (l) { return (l.name || "") + " " + (l.path || ""); })
            .join(" ");
          const hay = [t.from_name, t.from_address, t.subject, t.snippet, labelText]
            .map(function (x) { return String(x || "").toLowerCase(); })
            .join(" ");
          return hay.indexOf(q) >= 0;
        })
      : allThreads.slice();

    // Hide conversations that were just snoozed, before their POST confirms (#121 step 9). Empty in the
    // common case, so this costs nothing until a snooze is in flight.
    if (snoozePendingIds.size) list = list.filter(function (t) { return !snoozePendingIds.has(t.thread_id); });

    // Category tabs apply only in an inbox view, and only once the scrape has seen categories.
    const present = presentCategories();
    const showTabs = isInboxView() && present.size > 0;
    if (showTabs) {
      // Clamp to an existing tab (Primary always exists when the bar shows).
      if (categoryTab !== "primary" && !present.has(categoryTab)) categoryTab = "primary";
      list = list.filter(function (t) { return categoryMatches(t, categoryTab); });
    }
    filteredThreads = list;

    // Clamp the page to the current list, then slice it.
    const pageCount = Math.max(1, Math.ceil(filteredThreads.length / PAGE_SIZE));
    if (pageIndex > pageCount - 1) pageIndex = pageCount - 1;
    if (pageIndex < 0) pageIndex = 0;
    const start = pageIndex * PAGE_SIZE;
    pageThreads = filteredThreads.slice(start, start + PAGE_SIZE);

    inboxRoot.textContent = "";
    // The Inbox brief: a one-line collapsible bar at the top of All inboxes, only when enabled here.
    if (selection.kind === "allinboxes" && briefEnabledHere()) inboxRoot.appendChild(renderBriefBar());
    if (showTabs) inboxRoot.appendChild(renderCategoryTabs(present));

    if (filteredThreads.length === 0) {
      if (q) {
        inboxRoot.appendChild(el("div", "bento-status", "No messages match your search."));
      } else if (showTabs) {
        // Empty tab, but mail exists in others: keep the tabs, say this one's empty.
        inboxRoot.appendChild(el("div", "bento-status", "Nothing in this category."));
      } else {
        renderEmptyState();
      }
      return;
    }
    inboxRoot.appendChild(renderListToolbar());
    const ul = el("ul", "pf-v6-c-data-list pf-m-compact bento-list");
    ul.setAttribute("role", "list");
    ul.setAttribute("aria-label", currentTitle() + " threads");
    pageThreads.forEach(function (t) { ul.appendChild(renderThreadRow(t)); });
    inboxRoot.appendChild(ul);
    reapplyCursor();
  }

  // Thread-ids on the current page (used by select-all and the toolbar actions).
  function pageIds() {
    return pageThreads.map(function (t) { return t.thread_id; });
  }

  // Bulk "Labels": the shared picker across every selected conversation, from the labels the page already holds.
  function openBulkLabelPicker(threadIds) {
    const targets = pickerTargetsFor(threadIds || []);
    if (targets.length) openLabelPicker(targets, { account: sharedAccount(targets) });
  }


  // The Gmail-style toolbar above the list: a select-all checkbox (with dropdown caret),
  // refresh and a ⋮ menu on the left; "1–N of N" with ‹ › paging on the right. The select-all
  // checkbox, Refresh and paging are wired; the caret is decorative and ⋮ is greyed. Category tabs
  // (Primary/Promotions/…) are intentionally omitted, since the scrape does not expose Gmail's
  // categories, per spec ("hide the tab bar if not").
  // References into the live toolbar so selection changes can refresh it in place
  // (without re-rendering every row). Rebuilt each time renderListToolbar runs.
  let toolbarSelectAll = null;
  let toolbarSelActions = null;

  function renderListToolbar() {
    const total = filteredThreads.length;
    const listbar = el("div", "bento-listbar");

    const left = el("div", "bento-listbar__left");
    const selWrap = el("span", "bento-listbar__select");
    const sel = document.createElement("input");
    sel.type = "checkbox";
    sel.setAttribute("aria-label", "Select all on this page");
    sel.addEventListener("click", function (e) { e.stopPropagation(); });
    sel.addEventListener("change", function () {
      const ids = pageIds();
      if (sel.checked) ids.forEach(function (id) { selectedIds.add(id); });
      else ids.forEach(function (id) { selectedIds.delete(id); });
      applyCurrentView(); // re-render rows to reflect the bulk change
    });
    toolbarSelectAll = sel;
    selWrap.appendChild(sel);
    selWrap.appendChild(el("span", "bento-listbar__caret", "▾"));
    left.appendChild(selWrap);

    const refresh = el("button", "pf-v6-c-button pf-m-plain pf-m-small bento-listbar__refresh");
    refresh.type = "button";
    const refreshHint = "Refresh" + (lastSyncText ? " · " + lastSyncText : "");
    refresh.setAttribute("aria-label", refreshHint);
    refresh.title = refreshHint;
    if (syncing || (listReloading && !searchMode)) refresh.classList.add("is-spinning");
    refresh.appendChild(el("span", "bento-icon", "⟳"));
    refresh.addEventListener("click", function () { refreshBtn.click(); });
    toolbarRefreshEl = refresh; // so setSyncing can spin it and setSyncStatus can retitle it
    left.appendChild(refresh);

    // Selection actions, acting on every ticked thread. Same named SVG icons, order and tooltip wording
    // as the open-conversation toolbar (app-thread.js): both build buttons with cardIcon(svgIcon(...)) off
    // the shared BENTO_ACTIONS descriptors, so the two toolbars can't drift (a2885). Hidden until a row is ticked.
    const selActions = el("div", "bento-listbar__selactions");
    const bulkHandlers = {
      archive: function (ids) { doThreadAction("archive", ids); },
      delete: function (ids) { doThreadAction("trash", ids); },
      read: function (ids) { doThreadAction("read", ids); },
      unread: function (ids) { doThreadAction("unread", ids); },
      snooze: function (ids) { openSnoozePicker(ids); },
      move: function (ids) { doMoveTo(ids); },
      label: function (ids) { openBulkLabelPicker(ids); },
    };
    function barAction(key) {
      const spec = BENTO_ACTIONS[key];
      const fn = bulkHandlers[key];
      // cardIcon(svgIcon(...)) is the same shared builder the reader toolbar uses (app-thread.js act()),
      // off the same BENTO_ACTIONS descriptors, so the two toolbars' icons and wording can't drift (a2885).
      return cardIcon(svgIcon(spec.icon), spec.label, function () {
        const ids = Array.from(selectedIds);
        if (ids.length) fn(ids);
      });
    }
    BENTO_BULK_ORDER.forEach(function (key) { selActions.appendChild(barAction(key)); });
    toolbarSelActions = selActions;
    left.appendChild(selActions);

    const more = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
    more.type = "button";
    more.disabled = true;
    more.title = "More — Bento has no other actions for the list";
    more.setAttribute("aria-label", more.title);
    more.appendChild(el("span", "bento-icon", "⋮"));
    left.appendChild(more);
    listbar.appendChild(left);

    const right = el("div", "bento-listbar__right");
    if (searchMode) { // one growing list, with "Load more" under it instead of pages
      right.appendChild(el("span", "bento-listbar__range", "1–" + total + " of " + (total + searchUnloaded)));
      listbar.appendChild(right);
      syncToolbarSelection();
      return listbar;
    }
    const start = total > 0 ? pageIndex * PAGE_SIZE + 1 : 0;
    const end = Math.min(total, (pageIndex + 1) * PAGE_SIZE);
    const range = total > 0 ? start + "–" + end + " of " + total : "0 of 0";
    right.appendChild(el("span", "bento-listbar__range", range));
    const prev = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
    prev.type = "button"; prev.disabled = pageIndex <= 0;
    prev.setAttribute("aria-label", "Newer"); prev.appendChild(el("span", "bento-icon", "‹"));
    prev.addEventListener("click", function () {
      if (pageIndex > 0) { pageIndex -= 1; applyCurrentView(); }
    });
    const next = el("button", "pf-v6-c-button pf-m-plain pf-m-small");
    next.type = "button"; next.disabled = end >= total;
    next.setAttribute("aria-label", "Older"); next.appendChild(el("span", "bento-icon", "›"));
    next.addEventListener("click", function () {
      if (end < total) { pageIndex += 1; applyCurrentView(); }
    });
    right.appendChild(prev);
    right.appendChild(next);
    listbar.appendChild(right);

    syncToolbarSelection();
    return listbar;
  }

  // Reflect the current selection in the toolbar: the select-all tri-state and whether
  // the bulk-action group is shown.
  function syncToolbarSelection() {
    const onPage = pageIds().filter(function (id) { return selectedIds.has(id); }).length;
    if (toolbarSelectAll) {
      toolbarSelectAll.checked = onPage > 0 && onPage === pageThreads.length;
      toolbarSelectAll.indeterminate = onPage > 0 && onPage < pageThreads.length;
    }
    if (toolbarSelActions) {
      toolbarSelActions.classList.toggle("is-shown", selectedIds.size > 0);
    }
  }

  // Paint the cached list for the current selection instantly, with no network. Returns true when
  // it actually painted rows. ``seq`` (optional) ties the paint to a loadThreads call: if a newer
  // load started during the async cache read, we no-op so a slow view can't clobber a newer one.
  // getList swallows and logs its own failures (returning null), so a cache fault just means false.
  async function paintCachedThreads(targetPage, seq) {
    if (!bentoCache) return false;
    const cachedList = await bentoCache.getList(selection);
    if (typeof seq === "number" && seq !== loadSeq) return false;
    if (!cachedList || !cachedList.length) return false;
    allThreads = withUnsettledActions(cachedList, 0); // no telling how old the cached copy is
    listAskedAt = 0;
    pageIndex = typeof targetPage === "number" && targetPage > 0 ? targetPage : 0;
    applyCurrentView();
    return true;
  }

  async function loadThreads(targetPage) {
    // Loading a nav view always exits server-search mode (a nav click clears the search box too).
    searchMode = false;
    showSearchResults([]);
    cursorIndex = -1;
    alertSection.hidden = true;
    alertSection.textContent = "";
    // Guard against out-of-order resolves: if Scott clicks All Mail then Inbox, the slower
    // All-Mail fetch must not overwrite the inbox once it finally lands. Each call takes a
    // token; a stale token (a newer load started) bails without touching state or the DOM.
    const seq = ++loadSeq;
    // Spin the refresh ⟳ while this fetch is in flight, so a nav click -- even a re-click of the
    // current view -- shows the list is being reloaded rather than doing nothing visible (a2872).
    listReloading = true;
    // Stale-while-revalidate: paint the cached list for this view instantly (no network), then
    // fetch fresh below and re-render. Only show the "Loading…" placeholder when the cache has
    // nothing for this view, so a warm cache never flashes a blank list under the reader. The cached
    // paint re-renders the toolbar, so the ⟳ picks up the spin above.
    const painted = await paintCachedThreads(targetPage, seq);
    if (seq !== loadSeq) return;
    if (!painted) {
      inboxRoot.textContent = "";
      inboxRoot.appendChild(el("div", "bento-status", "Loading…"));
    }
    // A unified label (account "", with a path) shows the FULL cross-source history via the dedicated
    // endpoint -- every Gmail + Slack conversation ever carrying it, not just the sync window -- because
    // Scott wants "all the comms I've had with <customer> over time".
    const unifiedLabel =
      selection.kind === "label" && !selection.account && selection.path;
    let url;
    if (unifiedLabel) {
      url = "/api/labels/" + encodeURIComponent(selection.path) + "/conversations";
    } else {
      url = "/api/threads?limit=200";
    }
    if (!unifiedLabel && selection.kind === "label") {
      url += "&label=" + encodeURIComponent(selection.id);
      if (selection.account) url += "&account=" + encodeURIComponent(selection.account);
    } else if (selection.kind === "folder") {
      url +=
        "&account=" + encodeURIComponent(selection.account) +
        "&folder=" + encodeURIComponent(selection.folder);
    }
    // kind === "allinboxes": no account/folder params -> server unions enabled inboxes.
    const requestedAt = Date.now();
    try {
      const payload = await getJSON(url);
      if (seq !== loadSeq) return;
      // The full-history endpoint returns ``conversations``; the thread list returns ``threads``.
      const loaded = (payload && (payload.threads || payload.conversations)) || [];
      if (bentoCache) bentoCache.putList(selection, loaded);
      allThreads = withUnsettledActions(loaded, requestedAt);
      listAskedAt = requestedAt;
      // Default to page 0; a route restore (back/reload) passes the page to land on, clamped in
      // applyCurrentView once the filtered length is known.
      pageIndex = typeof targetPage === "number" && targetPage > 0 ? targetPage : 0;
      selectedIds.clear();
      // Only fetch the brief when it's enabled for this device (no model call otherwise).
      if (selection.kind === "allinboxes" && briefEnabledHere()) await loadCachedBrief();
      else inboxBrief = null;
      if (seq !== loadSeq) return;
      listReloading = false; // fetch landed: stop the ⟳ (applyCurrentView rebuilds the toolbar)
      applyCurrentView();
    } catch (err) {
      if (seq !== loadSeq) return;
      listReloading = false; // fetch failed, but this view's reload is over: stop the ⟳
      // Offline (or the service is briefly unreachable): if we already painted a cached list for this
      // view, keep it on screen rather than wiping it to an error. The freshness line still tells the
      // reader the data may be stale, and /api was never served from cache, so nothing here is faked.
      // Only when there was nothing to show do we clear and surface the error.
      if (painted) { applyCurrentView(); return; } // re-render to drop the spinner, keep the list
      allThreads = [];
      inboxRoot.textContent = "";
      showError("Couldn't reach the Bento service.");
    }
  }

