// Bento web app — left pane (All inboxes, per-account sections, label tree) and folder drawer. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Left pane: All inboxes + per-account sections -----------------------

  // A count pill, or null when the count is 0 — Gmail shows no "0" pills (Starred/Sent/Drafts/Spam/
  // Trash and an empty inbox read as "nothing here", not a literal 0). Callers append only non-null.
  function countBadge(count, noun) {
    const n = Number(count) || 0;
    if (n === 0) return null;
    const badge = el("span", "pf-v6-c-badge pf-m-read bento-folder__count", String(n));
    badge.setAttribute("aria-label", n + " " + (noun || "items"));
    return badge;
  }

  // The "All inboxes" row at the very top: the union of every enabled account's inbox.
  // Whether the unified LABELS section under All inboxes is collapsed. Persisted so it survives reloads.
  // Unlike the per-account sections there is no chevron: a second tap on the (already-current) All
  // inboxes row toggles it.
  function allInboxesLabelsCollapsed() {
    try { return localStorage.getItem("bento-allinboxes-labels-collapsed") === "1"; }
    catch (e) { console.warn("Bento: reading labels-collapsed pref failed", e); return false; }
  }
  function setAllInboxesLabelsCollapsed(collapsed) {
    try { localStorage.setItem("bento-allinboxes-labels-collapsed", collapsed ? "1" : "0"); }
    catch (e) { void e; }
  }

  function allInboxesNavItem() {
    const info = nav.all_inboxes || { label: "All inboxes", count: 0 };
    const item = el("li", "pf-v6-c-nav__item");
    item.setAttribute("role", "listitem");
    const link = el("button", "pf-v6-c-nav__link bento-allinboxes");
    link.type = "button";
    const current = !searchMode && selection.kind === "allinboxes";
    if (current) {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", info.label || "All inboxes"));
    const aiBadge = countBadge(info.count, "threads");
    if (aiBadge) link.appendChild(aiBadge);
    link.addEventListener("click", function () {
      // Every click selects and (re)loads All inboxes -- including a click on the already-current row,
      // which re-fetches the list (cached paint first, then fresh, with the ⟳ spinning) rather than
      // doing nothing (a2872). The LABELS section's own collapse now lives on its "Labels" heading, so
      // this row is free to always reload like every other nav entry.
      selectAllInboxes();
    });
    item.appendChild(link);
    return item;
  }

  // One account's folder row. Every folder opens and reads the same whether or not it holds mail,
  // Gmail-style: Sent, Trash and All Mail are plain, with no count badge (a2882). A folder is NEVER
  // muted just because its badge is zero -- the badge now counts unread, so a zero badge means "nothing
  // new", not "empty", and a folder full of read mail must not look disabled.
  function accountFolderItem(account, f) {
    const item = el("li", "pf-v6-c-nav__item");
    item.setAttribute("role", "listitem");
    const link = el("button", "pf-v6-c-nav__link");
    link.type = "button";
    const isCurrent =
      !searchMode &&
      selection.kind === "folder" &&
      selection.account === account.address &&
      selection.folder === f.id;
    if (isCurrent) {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", f.label || f.id));
    const fBadge = countBadge(f.count, "threads");
    if (fBadge) link.appendChild(fBadge);
    link.addEventListener("click", function () {
      selectFolder(account.address, f.id);
    });
    item.appendChild(link);
    return item;
  }

  // Build the label forest (roots + nested children) from one account's flat label list.
  function buildLabelTree(labelList) {
    const nodes = new Map();
    labelList.forEach(function (l) { nodes.set(l.id, { label: l, children: [] }); });
    const roots = [];
    nodes.forEach(function (node) {
      const pid = node.label.parent_id;
      if (pid != null && nodes.has(pid)) nodes.get(pid).children.push(node);
      else roots.push(node);
    });
    const byName = function (a, b) {
      return String(a.label.name || a.label.path || "")
        .localeCompare(String(b.label.name || b.label.path || ""));
    };
    (function sortRec(arr) {
      arr.sort(byName);
      arr.forEach(function (n) { sortRec(n.children); });
    })(roots);
    // Pin Scott's four action labels to the top, in his triage order, the way Gmail keeps them
    // above the rest. Everything else stays alphabetical below. Matched by path (fallback name).
    const pinIndex = function (node) {
      const key = (node.label.path || node.label.name || "");
      return ACTION_LABEL_ORDER.indexOf(key);
    };
    roots.sort(function (a, b) {
      const ia = pinIndex(a);
      const ib = pinIndex(b);
      if (ia !== -1 || ib !== -1) {
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      }
      return byName(a, b);
    });
    return roots;
  }

  // Prune a label forest to a case-insensitive substring query against each node's FULL path
  // ("jpmc" matches "organizations/Customers/JPMC"). A node is kept if it matches OR has a kept
  // descendant, so a matched child's ancestors stay for context. Empty query returns the forest as-is.
  function filterLabelForest(roots, query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return roots;
    function filterNode(node) {
      const path = String(node.label.path || node.label.name || "").toLowerCase();
      const kids = [];
      (node.children || []).forEach(function (c) {
        const fc = filterNode(c);
        if (fc) kids.push(fc);
      });
      if (path.indexOf(q) !== -1 || kids.length) {
        return { label: node.label, children: kids };
      }
      return null;
    }
    const out = [];
    (roots || []).forEach(function (r) {
      const f = filterNode(r);
      if (f) out.push(f);
    });
    return out;
  }

  // Render one label node (and its children) under an account. ``filtering`` forces every branch open
  // so filtered matches are visible without the user expanding each ancestor.
  function labelNavItem(account, node, level, filtering) {
    const label = node.label;
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && (filtering || expandedLabels.has(label.id));

    const item = el("li", "pf-v6-c-nav__item bento-label-item");
    item.setAttribute("role", "listitem");

    const rowWrap = el("div", "bento-label-row");
    // Indent by depth. The multiplier is an integer we control — never a
    // label-derived value — so writing it into an inline style is safe.
    rowWrap.style.paddingInlineStart = 0.75 + level * 0.75 + "rem";

    if (hasChildren) {
      const toggle = el("button", "bento-label-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute(
        "aria-label",
        (expanded ? "Collapse " : "Expand ") + (label.name || "label")
      );
      const icon = el("span", "bento-label-toggle__icon", "▸");
      icon.setAttribute("aria-hidden", "true");
      toggle.appendChild(icon);
      toggle.addEventListener("click", function (e) {
        e.stopPropagation();
        if (expandedLabels.has(label.id)) expandedLabels.delete(label.id);
        else expandedLabels.add(label.id);
        syncExpandState();
        renderSidebar();
      });
      rowWrap.appendChild(toggle);
    } else {
      const spacer = el("span", "bento-label-spacer");
      spacer.setAttribute("aria-hidden", "true");
      rowWrap.appendChild(spacer);
    }

    const link = el("button", "pf-v6-c-nav__link");
    link.type = "button";
    const isCurrent =
      !searchMode &&
      selection.kind === "label" &&
      selection.account === account.address &&
      selection.id === label.id;
    if (isCurrent) {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", label.name || label.path || "(label)"));
    const lBadge = countBadge(label.count, "threads");
    if (lBadge) link.appendChild(lBadge);
    link.addEventListener("click", function () {
      selectLabel(account.address, label.id, label.path);
    });
    rowWrap.appendChild(link);

    item.appendChild(rowWrap);

    if (hasChildren) {
      const subnav = el("ul", "pf-v6-c-nav__list bento-subnav");
      subnav.setAttribute("role", "list");
      subnav.hidden = !expanded;
      node.children.forEach(function (child) {
        subnav.appendChild(labelNavItem(account, child, level + 1, filtering));
      });
      item.appendChild(subnav);
    }

    return item;
  }

  // One collapsible account section: a header (colour dot + name), then the account's folders
  // and its own label/channel tree.
  function accountSection(account) {
    // While a label filter is active, show the account's label tree pruned to matches and force the
    // account open only when it HAS a match (so unrelated accounts collapse out of the way).
    const filtering = !!navLabelFilter;
    const labelForest = filtering
      ? filterLabelForest(buildLabelTree(account.labels || []), navLabelFilter)
      : buildLabelTree(account.labels || []);
    const open = filtering ? labelForest.length > 0 : expandedAccounts.has(account.address);
    const item = el("li", "pf-v6-c-nav__item bento-account");
    item.setAttribute("role", "listitem");

    const header = el("button", "bento-account__header");
    header.type = "button";
    header.setAttribute("aria-expanded", String(open));
    const caret = el("span", "bento-account__caret", open ? "▾" : "▸");
    caret.setAttribute("aria-hidden", "true");
    header.appendChild(caret);
    const dot = el("span", "bento-account__dot");
    dot.style.backgroundColor = accountColor(account.address);
    header.appendChild(dot);
    header.appendChild(
      el("span", "bento-account__name", account.display_name || account.address)
    );
    // Unread conversation count for this account (Gmail-style), omitted at zero.
    const unreadN = Number(account.unread) || 0;
    if (unreadN > 0) {
      const count = el("span", "bento-account__count", String(unreadN));
      count.setAttribute("aria-label", unreadN + " unread");
      header.appendChild(count);
    }
    header.addEventListener("click", function () {
      if (expandedAccounts.has(account.address)) expandedAccounts.delete(account.address);
      else expandedAccounts.add(account.address);
      syncExpandState();
      renderSidebar();
    });
    item.appendChild(header);

    if (open) {
      const sub = el("ul", "pf-v6-c-nav__list bento-account__body");
      sub.setAttribute("role", "list");
      // Folders are hidden while filtering labels — the filter is about finding a label, not a folder.
      if (!filtering) {
        (account.folders || []).forEach(function (f) {
          sub.appendChild(accountFolderItem(account, f));
        });
      }
      if (labelForest.length) {
        const heading = el("li", "bento-nav__heading", "Labels");
        heading.setAttribute("role", "presentation");
        sub.appendChild(heading);
        labelForest.forEach(function (root) {
          sub.appendChild(labelNavItem(account, root, 0, filtering));
        });
      } else if (account.kind === "gmail" && !filtering) {
        const hint = el("li", "bento-nav__hint", "Open a label in Gmail to sync it");
        hint.setAttribute("role", "presentation");
        sub.appendChild(hint);
      }
      item.appendChild(sub);
    }
    return item;
  }

  // The unified LABELS section directly under All inboxes: every label in use by any account, merged
  // by path. Opening one shows that label's conversations across all accounts. The label-filter box
  // prunes it like the per-account trees. Rendered with a pseudo-account whose address is "" so a
  // click selects the label un-scoped (selection.account "" -> server unions every account).
  function unifiedLabelsSection() {
    const labels = (nav.all_inboxes && nav.all_inboxes.labels) || [];
    if (!labels.length) return null;
    const filtering = !!navLabelFilter;
    const forest = filtering
      ? filterLabelForest(buildLabelTree(labels), navLabelFilter)
      : buildLabelTree(labels);
    if (!forest.length) return null;
    const frag = document.createDocumentFragment();
    // The "Labels" heading is this section's collapse control (its chevron), persisted in localStorage.
    // A label filter pins it open so matches are always visible. The heading ALWAYS renders (even when
    // collapsed) so there is a way back open -- the All inboxes row no longer toggles it (a2872).
    const collapsed = allInboxesLabelsCollapsed() && !filtering;
    const heading = el("li", "bento-nav__heading");
    heading.setAttribute("role", "presentation");
    const headBtn = el("button", "bento-nav__heading-btn");
    headBtn.type = "button";
    headBtn.disabled = filtering;
    headBtn.setAttribute("aria-expanded", String(!collapsed));
    const caret = el("span", "bento-account__caret", collapsed ? "▸" : "▾");
    caret.setAttribute("aria-hidden", "true");
    headBtn.appendChild(caret);
    headBtn.appendChild(el("span", null, "Labels"));
    headBtn.addEventListener("click", function () {
      setAllInboxesLabelsCollapsed(!allInboxesLabelsCollapsed());
      renderSidebar();
    });
    heading.appendChild(headBtn);
    frag.appendChild(heading);
    if (!collapsed) {
      const allAccount = { address: "" };
      forest.forEach(function (root) {
        frag.appendChild(labelNavItem(allAccount, root, 0, filtering));
      });
    }
    return frag;
  }

  // Read the drafts that need him, for the Drafts row, its count and its list. Two reads can overlap and answer out of
  // order, so only the last one asked for counts: the other put a count back that was no longer true (a2914).
  let draftsAsked = 0;
  async function loadDrafts() {
    const asked = ++draftsAsked;
    let drafts;
    try {
      const res = await getJSON("/api/drafts");
      drafts = (res && res.drafts) || [];
    } catch (err) {
      // Server unreachable: no Drafts row until the next refresh, like the folders on the same failure.
      drafts = [];
      console.warn("Bento: /api/drafts unavailable:", err);
    }
    if (asked !== draftsAsked) return;
    const changed = JSON.stringify(drafts) !== JSON.stringify(draftsNeeding);
    draftsNeeding = drafts;
    if (changed) { // it is also read every few seconds, and a redraw takes the keyboard off the sidebar
      renderSidebar();
      if (!draftsView.hidden) renderDraftsList();
    }
    if (!currentThread) return;
    restoreUnsent(currentThread.thread_id);
    if (restoreFailedSends(currentThread.thread_id)) redrawInPlace();
  }

  // Why a draft is listed, in Scott's words.
  function draftStateText(d) {
    if (d.state === "sending") return d.source === "messages" ? TEXT_WAITING : "Sending now…";
    if (d.state === "queued") return "Waiting to send" + (d.result ? ": " + d.result : "");
    if (d.result || d.maybe_sent) return bentoSendTrouble(d.maybe_sent, d.result);
    return "Not sent yet";
  }

  function renderDraftsList() {
    draftsListEl.textContent = "";
    if (!draftsNeeding.length) {
      draftsListEl.appendChild(el("li", "bento-field__hint", "No drafts need you."));
      return;
    }
    draftsNeeding.forEach(function (d) {
      const li = el("li", "bento-draft");
      const open = el("button", "bento-draft__open");
      open.type = "button";
      const who = d.source === "messages" ? "Message" : d.source === "slack" ? "Slack reply"
        : (d.to ? "To " + d.to : "No recipient");
      open.appendChild(el("div", "bento-draft__head", d.subject || "(no subject)"));
      open.appendChild(el("div", "bento-draft__meta", who + " · from " + d.account));
      const failed = d.state === "draft" && (!!d.result || d.maybe_sent);
      open.appendChild(el("div", "bento-draft__state" + (failed ? " bento-draft__state--failed" : ""),
        draftStateText(d)));
      open.disabled = d.state !== "draft";
      open.addEventListener("click", function () {
        closeOverlay(draftsView);
        openDraftById(d.id);
      });
      li.appendChild(open);
      const actions = el("div", "bento-draft__actions");
      if (d.state === "queued") {
        actions.appendChild(draftButton("Stop sending", function () {
          return postJSON("/api/drafts/" + d.id + "/unqueue", {});
        }));
      } else if (d.state === "draft") {
        actions.appendChild(draftButton("Discard", function () {
          return deleteDraft(d.id).then(function (gone) { if (gone) forgetUnsent(d.id); });
        }));
      }
      li.appendChild(actions);
      draftsListEl.appendChild(li);
    });
  }

  function draftButton(label, act) {
    const btn = el("button", "pf-v6-c-button pf-m-link pf-m-inline", label);
    btn.type = "button";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      Promise.resolve(act()).then(loadDrafts).then(function () { btn.disabled = false; }, function (err) {
        console.warn("Bento: draft " + label + " failed", err);
        btn.disabled = false;
        showToast("Couldn't do that.", "danger");
      });
    });
    return btn;
  }

  function openDraftsView() {
    renderDraftsList();
    openOverlay(draftsView, draftsPanel);
    loadDrafts();
  }

  // The unified Starred row under All inboxes: every enabled account's starred threads, Gmail and chat
  // alike (server folder=starred, no account scope). Carries a count badge (same predicate as the list,
  // a2864), omitted at zero like Gmail. Separate from the unlabelled unified folders below because only
  // it shows a count.
  function unifiedStarredItem() {
    const item = el("li", "pf-v6-c-nav__item");
    item.setAttribute("role", "listitem");
    const link = el("button", "pf-v6-c-nav__link");
    link.type = "button";
    if (!searchMode && selection.kind === "folder" && selection.account === "" && selection.folder === "starred") {
      link.classList.add("pf-m-current");
      link.setAttribute("aria-current", "page");
    }
    link.appendChild(el("span", "bento-folder__label", "Starred"));
    const count = (nav.all_inboxes && Number(nav.all_inboxes.starred)) || 0;
    const badge = countBadge(count, "threads");
    if (badge) link.appendChild(badge);
    link.addEventListener("click", function () { selectFolder("", "starred"); });
    item.appendChild(link);
    return item;
  }

  function renderSidebar() {
    folderList.textContent = "";
    folderList.appendChild(allInboxesNavItem());
    // Starred first (Gmail-ish), then Archived, Spam and Trash across every account and platform, right
    // under All inboxes. Requests is the Messenger message-request folder ("You may know" + Spam), which
    // the inbox and counts hide.
    folderList.appendChild(unifiedStarredItem());
    [["archived", "Archived"], ["requests", "Requests"], ["spam", "Spam"], ["trash", "Trash"]].forEach(function (pair) {
      const item = el("li", "pf-v6-c-nav__item");
      item.setAttribute("role", "listitem");
      const link = el("button", "pf-v6-c-nav__link");
      link.type = "button";
      if (!searchMode && selection.kind === "folder" && selection.account === "" && selection.folder === pair[0]) {
        link.classList.add("pf-m-current");
        link.setAttribute("aria-current", "page");
      }
      link.appendChild(el("span", "bento-folder__label", pair[1]));
      link.addEventListener("click", function () { selectFolder("", pair[0]); });
      item.appendChild(link);
      folderList.appendChild(item);
    });
    // The Drafts row, only while a draft needs Scott; it opens the Drafts panel.
    if (draftsNeeding.length) {
      const item = el("li", "pf-v6-c-nav__item");
      item.setAttribute("role", "listitem");
      const link = el("button", "pf-v6-c-nav__link");
      link.type = "button";
      link.appendChild(el("span", "bento-folder__label", "Drafts"));
      link.appendChild(countBadge(draftsNeeding.length, "drafts"));
      link.addEventListener("click", openDraftsView);
      item.appendChild(link);
      folderList.appendChild(item);
    }
    // The unified LABELS section renders its own collapse control (the "Labels" heading), so it is
    // always built when there are labels to show; the heading stays put when collapsed so the rows can
    // be brought back.
    const unified = unifiedLabelsSection();
    if (unified) folderList.appendChild(unified);
    (nav.accounts || []).forEach(function (account) {
      folderList.appendChild(accountSection(account));
    });
  }

  // Per-account default reading tab, for picking the initial tab when a thread opens. Best-effort: if
  // /api/accounts is unavailable, accountDefaultTab falls back by account kind.
  async function loadAccountPrefs() {
    try {
      const acctPayload = await getJSON("/api/accounts");
      selfIdent = (acctPayload && acctPayload.self) || { name: "", address: "" };
      accountTabs = {};
      accountAi = {};
      const known = (acctPayload && acctPayload.accounts) || [];
      // Cache the enabled, approved accounts (with their source kind) for the platform phrase search, so
      // runSearch picks the searchable ones off the descriptors without a second /api/accounts fetch (a2871).
      enabledAccounts = known.filter(function (a) { return a && a.enabled && a.address && a.kind; });
      accountsReadOk = true; // a good read: startPlatformSearch need not retry /api/accounts at search time
      // Until the sidebar's own load lands, its accounts stand in, so a thread opened first has the right colours.
      if (!nav.accounts.length) {
        nav.accounts = known.filter(function (a) { return a && a.enabled; })
          .map(function (a) { return Object.assign({ folders: [], labels: [] }, a); });
      }
      known.forEach(function (a) {
        if (!a || !a.address) return;
        accountTabs[a.address] = a.default_tab || "";
        // Per-account AI routing: provider (server-classified, fail-closed) and whether its provider
        // key is present. Falls back to the client allowlist mirror when the server omits provider.
        accountAi[a.address] = {
          provider: a.provider || providerForAddress(a.address),
          keyPresent: a.openrouter_key_present === true,
        };
      });
      accountsReadGate.settle(); // a good read has landed: a waiting platform search can proceed
    } catch (acctErr) {
      console.warn("Bento: /api/accounts unavailable", acctErr); // like loadFolders; accountsReadOk stays false
      accountsReadGate.settle(); // still open the gate: a search waiting on it recovers via the search-time retry
    }
  }

  async function loadFolders() {
    loadDrafts(); // the Drafts row rides along with every sidebar refresh
    try {
      const payload = await getJSON("/api/folders");
      nav = {
        all_inboxes: (payload && payload.all_inboxes) || nav.all_inboxes,
        accounts: (payload && payload.accounts) || [],
      };
    } catch (err) {
      nav = {
        all_inboxes: { id: "allinboxes", label: "All inboxes", count: 0 },
        accounts: [],
      };
      console.warn("Bento: /api/folders unavailable:", err);
    }
    await loadAccountPrefs();
    // Rebuild the id->label map from every account's labels, for titles.
    labelsById.clear();
    (nav.accounts || []).forEach(function (a) {
      (a.labels || []).forEach(function (l) {
        if (l && l.id != null) labelsById.set(l.id, l);
      });
    });
    // Expand state: restore from localStorage (per device) if the user has set it; otherwise the
    // first-ever default opens every account + nested group, then persists that. navInitialized is
    // per-session, so each reload re-seeds from the stored state (read before the sidebar renders).
    if (!navInitialized) {
      const storedAccts = uiState.expandedAccounts;
      const storedPaths = uiState.expandedLabelPaths;
      const hasStored = Array.isArray(storedAccts) || Array.isArray(storedPaths);
      if (hasStored) {
        (storedAccts || []).forEach(function (a) { expandedAccounts.add(a); });
        (nav.accounts || []).forEach(function (a) {
          (a.labels || []).forEach(function (l) {
            if (l && l.path && (storedPaths || []).indexOf(l.path) !== -1) expandedLabels.add(l.id);
          });
        });
      } else {
        (nav.accounts || []).forEach(function (a) {
          expandedAccounts.add(a.address);
          // Pre-collect the set of parent ids once (O(n)) instead of re-scanning every label for a
          // child on each label (O(n^2)): open any label that is some other label's parent.
          const parentIds = new Set();
          (a.labels || []).forEach(function (c) {
            if (c && c.parent_id != null) parentIds.add(c.parent_id);
          });
          (a.labels || []).forEach(function (l) {
            if (parentIds.has(l.id)) expandedLabels.add(l.id);
          });
        });
        syncExpandState();
      }
      navInitialized = true;
    }
    // Keep the selection valid: if an ACCOUNT-SCOPED selection's account vanished (disabled), fall
    // back to All inboxes. A unified folder/label view carries account === "" (it spans every
    // account) and must be preserved -- the old check reset it on every nav refresh because no real
    // address equals "".
    if (selection.kind !== "allinboxes" && selection.account) {
      const present = (nav.accounts || []).some(function (a) {
        return a.address === selection.account;
      });
      if (!present) selection = { kind: "allinboxes" };
    }
    renderSidebar();
  }

  // The flat label list for the picker (assigning labels to a thread). The nav gets its
  // labels per-account from /api/folders; this is only for the picker.
  async function loadLabels() {
    try {
      const payload = await getJSON("/api/labels");
      labels = (payload && payload.labels) || [];
    } catch (err) {
      labels = [];
      console.warn("Bento: /api/labels unavailable:", err);
    }
  }

  // Clicking Inbox, a folder or a label is a list navigation: it must leave any open conversation
  // behind. Close the detail pane in place and drop the thread out of the hash (replaceState, not
  // history.back — a nav click goes to the NEW view, not back to the previous list), so the new
  // selection's list is what shows and the URL no longer names a thread.
  function leaveThreadForNav() {
    closeThreadPane();
    history.replaceState(null, "", listHash());
  }

  function selectAllInboxes() {
    selection = { kind: "allinboxes" };
    renderSidebar();
    leaveThreadForNav();
    searchInput.value = "";
    closeFolderDrawer();
    loadThreads();
  }

  function selectFolder(account, folder) {
    selection = { kind: "folder", account: account, folder: folder };
    renderSidebar();
    leaveThreadForNav();
    searchInput.value = "";
    closeFolderDrawer();
    loadThreads();
  }

  function selectLabel(account, id, path) {
    // ``path`` is carried for a unified label (account ""): its click shows the full cross-source
    // history (every conversation ever, Gmail + Slack), not the windowed per-account list.
    selection = { kind: "label", account: account, id: id, path: path || "" };
    renderSidebar();
    leaveThreadForNav();
    searchInput.value = "";
    closeFolderDrawer();
    loadThreads();
  }

  // --- Folder drawer (narrow screens) --------------------------------------

  function closeFolderDrawer() {
    const wasOpen = sidebar.classList.contains("is-open");
    sidebar.classList.remove("is-open");
    folderScrim.hidden = true;
    menuBtn.setAttribute("aria-expanded", "false");
    if (wasOpen && narrowMQ.matches) menuBtn.focus();
  }

