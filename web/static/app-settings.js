// Bento web app — settings form, accounts list and per-account routing widgets. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Settings ------------------------------------------------------------

  // PatternFly form-control: a wrapper span draws the border, the input lives
  // inside it. Returns { wrap, input } so callers can read the value back.
  function textField(id, labelText, value, type) {
    const field = el("div", "bento-field");
    const label = el("label", null, labelText);
    label.setAttribute("for", id);
    field.appendChild(label);

    const control = el("span", "pf-v6-c-form-control");
    const input = el("input");
    input.id = id;
    input.type = type || "text";
    if (value != null) input.value = String(value);
    control.appendChild(input);
    field.appendChild(control);

    return { field: field, input: input };
  }

  // Like textField, but a <select> (for the model-picker role dropdowns). Same {field, input}
  // shape so callers read input.value exactly as a text field.
  function selectField(id, labelText) {
    const field = el("div", "bento-field");
    const label = el("label", null, labelText);
    label.setAttribute("for", id);
    field.appendChild(label);
    const control = el("span", "pf-v6-c-form-control pf-m-select");
    const input = document.createElement("select");
    input.id = id;
    control.appendChild(input);
    field.appendChild(control);
    return { field: field, input: input };
  }

  // A per-million price string for a model option, when /api/models supplies pricing. Accepts either a
  // ready-made `price` string ("$0.10/$0.50 per M") or numeric `price_in`/`price_out` (USD per million
  // input/output tokens). Returns "" when no price is available (e.g. Vertex models).
  function modelPrice(m) {
    if (m && typeof m.price === "string" && m.price.trim()) return m.price.trim();
    const pin = m && m.price_in, pout = m && m.price_out;
    if (pin != null && pout != null) {
      const fmt = function (v) { return "$" + Number(v).toFixed(2); };
      return fmt(pin) + "/" + fmt(pout) + " per M";
    }
    return "";
  }

  // "<name> · <tier> · <price> · <status>" label for a model option from /api/models. Price only when
  // the provider supplies it; "no access" only when the probe says the model isn't callable.
  function modelOptionLabel(m) {
    const tier = m.tier ? " · " + m.tier : "";
    const price = modelPrice(m);
    const priceStr = price ? " · " + price : "";
    const status = m.status === "available" ? "" : " · no access";
    return (m.name || m.id) + tier + priceStr + status;
  }

  // Fill a role <select> from the /api/models list: a "Default" option first, then every model
  // (unavailable ones shown but disabled). Keeps the currently-selected id selected; if that id
  // isn't in the list, adds it as a visible "(saved, not listed)" option so nothing silently drops.
  function populateRoleSelect(select, models, currentId) {
    select.textContent = "";
    const def = document.createElement("option");
    def.value = "";
    def.textContent = "Default (newest available)";
    select.appendChild(def);
    let matched = !currentId;
    (models || []).forEach(function (m) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = modelOptionLabel(m);
      if (m.status !== "available") opt.disabled = true;
      if (m.id === currentId) { opt.selected = true; matched = true; }
      select.appendChild(opt);
    });
    if (!matched && currentId) {
      const opt = document.createElement("option");
      opt.value = currentId;
      opt.textContent = currentId + " · (saved, not listed)";
      opt.selected = true;
      select.appendChild(opt);
    }
    if (!currentId) def.selected = true;
  }

  // An MCP memory server's settings: its side, where to reach it, where its token FILE is (never
  // the token), optional tool names (blank = discovered), default tags and the "who am I" query.
  // onSave gets the server object; onClear, when given, adds a "Use the default" button.
  function memoryServerForm(idPrefix, server, onSave, onClear) {
    const wrap = el("div", "bento-memory-server");
    const side = selectField(idPrefix + "-side", "Side");
    [["work", "Work"], ["personal", "Personal"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      side.input.appendChild(opt);
    });
    side.input.value = server.side || "work";
    wrap.appendChild(side.field);
    const fields = [
      ["url", "Server URL"], ["url_env", "…or env var holding the URL"],
      ["credential_file", "Token file path"], ["credential_file_env", "…or env var holding the token file path"],
      ["search_tool", "Search tool (blank = discover)"], ["store_tool", "Store tool (blank = discover)"],
      ["delete_tool", "Delete tool (blank = discover)"], ["context_query", "\"Who am I\" search"],
    ].map(function (pair) {
      const f = textField(idPrefix + "-" + pair[0], pair[1], server[pair[0]] || "");
      wrap.appendChild(f.field);
      return [pair[0], f.input];
    });
    const tags = textField(idPrefix + "-tags", "Default tags (comma-separated)", (server.default_tags || []).join(", "));
    wrap.appendChild(tags.field);
    wrap.appendChild(el("p", "bento-field__hint",
      "A work server should carry the redhat tag, so Red Hat nuggets stay out of the agents that may not see them."));
    const buttons = el("div", "bento-field");
    const save = el("button", "pf-v6-c-button pf-m-secondary");
    save.type = "button";
    save.appendChild(el("span", "pf-v6-c-button__text", "Save memory server"));
    save.addEventListener("click", function () {
      const out = { side: side.input.value };
      fields.forEach(function (f) { out[f[0]] = f[1].value.trim(); });
      out.default_tags = tags.input.value.split(",").map(function (t) { return t.trim(); }).filter(Boolean);
      onSave(out);
    });
    buttons.appendChild(save);
    if (onClear) {
      const clear = el("button", "pf-v6-c-button pf-m-link");
      clear.type = "button";
      clear.appendChild(el("span", "pf-v6-c-button__text", "Use the default"));
      clear.addEventListener("click", onClear);
      buttons.appendChild(clear);
    }
    wrap.appendChild(buttons);
    return wrap;
  }

  function switchField(id, labelText, checked) {
    const wrap = el("label", "pf-v6-c-switch");
    wrap.setAttribute("for", id);
    const input = el("input", "pf-v6-c-switch__input");
    input.type = "checkbox";
    input.id = id;
    input.checked = !!checked;
    wrap.appendChild(input);
    wrap.appendChild(el("span", "pf-v6-c-switch__toggle"));
    wrap.appendChild(el("span", "pf-v6-c-switch__label", labelText));
    return { wrap: wrap, input: input };
  }

  // Settings → Your avatar: the initial shown on your OWN message cards, and where it comes from.
  // Three sources — your name, your account username, or a letter you type — mirrored to the server so
  // every device agrees. A live preview shows the letter and which source produced it. The letter's
  // colour is picked from each account's colour at render, so it stays readable even on a white account
  // (Messenger).
  function selfAvatarFieldset() {
    const set = el("fieldset", "bento-fieldset");
    set.appendChild(el("legend", null, "Your avatar"));
    set.appendChild(el("p", "bento-field__hint",
      "The letter on your own message cards. Pick where it comes from; its colour adjusts to stay "
        + "readable on any account colour."));
    const status = el("p", "bento-settings__status");
    status.setAttribute("aria-live", "polite");

    const cfg = (appSettings && appSettings.self_avatar) || {};
    const current = (cfg.source === "username" || cfg.source === "manual") ? cfg.source : "name";
    const id = selfIdent || {};

    // The manual letter, enabled only when "A letter I choose" is selected.
    const letter = textField("set-self-avatar-letter", "Your letter", cfg.letter || "", "text");
    letter.input.maxLength = 1;
    letter.input.disabled = current !== "manual";

    // Live preview: the resolved initial on a swatch, plus the source it came from.
    const preview = el("div", "bento-self-avatar-preview");
    const swatch = el("span", "bento-avatar bento-msg__avatar bento-self-avatar-preview__swatch");
    const previewText = el("span", "bento-field__hint");
    preview.appendChild(swatch);
    preview.appendChild(previewText);
    function refreshPreview(source) {
      const typed = (letter.input.value || "").trim();
      const initial = bentoSelfInitial(source, typed, id.name, id.address);
      swatch.textContent = initial;
      // A fixed mid-blue just to show the contrast pick; the real card uses the account colour.
      swatch.style.backgroundColor = "#0066cc";
      swatch.style.color = bentoAvatarTextColor("#0066cc");
      let from;
      if (source === "manual") from = typed ? "the letter you chose" : "your name (no letter typed yet)";
      else if (source === "username") from = "your username" + (id.address ? " (" + id.address.split("@")[0] + ")" : "");
      else from = "your name" + (id.name ? " (" + id.name + ")" : "");
      previewText.textContent = "Shows “" + initial + "” — from " + from + ".";
    }

    function save(source) {
      const body = { source: source };
      if (source === "manual") body.letter = (letter.input.value || "").trim().slice(0, 1);
      patchSettings({ self_avatar: body }, status);
    }

    const group = el("div", "bento-theme-choices");
    const radios = [];
    [["name", "My name"], ["username", "My username"], ["manual", "A letter I choose"]].forEach(function (pair) {
      const row = el("label", "bento-setting-row");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "bento-self-avatar-source";
      input.value = pair[0];
      input.className = "bento-setting-row__cb";
      input.checked = current === pair[0];
      radios.push(input);
      input.addEventListener("change", function () {
        if (!input.checked) return;
        letter.input.disabled = pair[0] !== "manual";
        refreshPreview(pair[0]);
        save(pair[0]);
      });
      row.appendChild(input);
      row.appendChild(el("span", "bento-setting-row__label", pair[1]));
      group.appendChild(row);
    });
    set.appendChild(group);
    set.appendChild(letter.field);
    set.appendChild(preview);
    function selectedSource() {
      for (let i = 0; i < radios.length; i++) if (radios[i].checked) return radios[i].value;
      return "name";
    }
    letter.input.addEventListener("input", function () { refreshPreview(selectedSource()); });
    letter.input.addEventListener("change", function () {
      if (!letter.input.disabled) save("manual");
    });
    refreshPreview(current);
    set.appendChild(status);
    return set;
  }

  function renderSettingsForm(settings) {
    settingsForm.textContent = "";
    const s = settings || {};
    lastSettings = s;
    appSettings = s;  // keep the client-pref mirror (inbox brief, theme) fresh when settings open

    // Sources are per-account now (the Accounts sliders below); the old global Gmail/Slack
    // toggles are gone.

    // --- Accounts (per detected account: enable, name, colour) ---
    const accountsSet = el("fieldset", "bento-fieldset");
    accountsSet.appendChild(el("legend", null, "Accounts"));
    accountsSet.appendChild(
      el(
        "p",
        "bento-field__hint",
        "Each account you've approved. Turn one off to hide it from All inboxes " +
          "and the nav and stop syncing it; its stored mail stays. A newly detected account " +
          "stores nothing until you approve it. Each one shows its live status — signed in, " +
          "whether its tab is awake, when it last synced — with the buttons to nudge it."
      )
    );
    const accountsList = el("div", "bento-accounts");
    accountsList.setAttribute("aria-live", "polite");
    accountsList.appendChild(el("p", "bento-field__hint", "Loading accounts…"));
    accountsSet.appendChild(accountsList);
    settingsForm.appendChild(accountsSet);
    accountsListEl = accountsList; // so a colour save can repaint these rows without a reload
    populateAccounts(accountsList);

    // --- Appearance (theme) ---
    settingsForm.appendChild(appearanceFieldset());

    // --- Your avatar (the initial on your own message cards) ---
    settingsForm.appendChild(selfAvatarFieldset());

    // --- Newsletter memory: the Bento-wide default MCP memory server ---
    const memSet = el("fieldset", "bento-fieldset");
    memSet.appendChild(el("legend", null, "Newsletter memory"));
    memSet.appendChild(el("p", "bento-field__hint",
      "The MCP memory server newsletter nuggets read context from and save to, for accounts without "
        + "their own. An account only uses a server for its side: personal or work."));
    const memStatus = el("div", "bento-settings__status");
    const saveMode = el("label", "bento-newsletter-sender");
    saveMode.appendChild(document.createTextNode("Save nuggets to memory: "));
    const saveSel = el("select");
    [["manual", "When I press Save"], ["auto", "Automatically"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      saveSel.appendChild(opt);
    });
    saveSel.value = s.newsletter_save === "auto" ? "auto" : "manual";
    saveSel.addEventListener("change", function () {
      patchSettings({ newsletter_save: saveSel.value }, memStatus);
    });
    saveMode.appendChild(saveSel);
    memSet.appendChild(saveMode);
    memSet.appendChild(memoryServerForm("set-mem", s.memory_server || {}, function (server) {
      patchSettings({ memory_server: server }, memStatus);
    }));
    memSet.appendChild(memStatus);
    settingsForm.appendChild(memSet);

    // --- Inbox brief (per-device visibility + initial state) ---
    settingsForm.appendChild(inboxBriefFieldset());

    // --- Keyboard shortcuts + phone swipe ---
    settingsForm.appendChild(shortcutsFieldset());

    // --- Local cache (per device: size + clear) ---
    settingsForm.appendChild(localCacheFieldset());

    // Connectors and Source health are gone (a2863): each account's own box in the Accounts list above
    // now carries its service, on/off, lookback AND its live health (signed in, tab state, last sync, a
    // quiet/error warning) with the nudge controls — so there is one place per account, not three lists.

    // AI models are configured per account now (Accounts → <name> → AI models), with the provider
    // fixed by the account: Red Hat on Vertex, personal on OpenRouter. There is no global model picker.

    // --- Sync interval ---
    const syncSet = el("fieldset", "bento-fieldset");
    syncSet.appendChild(el("legend", null, "Sync"));
    const interval = textField(
      "set-sync-interval", "Sync interval (seconds)",
      s.sync_interval_seconds != null ? s.sync_interval_seconds : "", "number"
    );
    interval.input.min = "0";
    syncSet.appendChild(interval.field);

    // --- Sync window (how far back the list shows mail) ---
    const windowDaysRaw = s.sync_window_days;
    const allMail = windowDaysRaw === 0;
    const allSwitch = switchField("set-window-all", "Show all mail", allMail);
    const allField = el("div", "bento-field"); allField.appendChild(allSwitch.wrap);
    syncSet.appendChild(allField);
    const windowDays = textField(
      "set-window-days", "Show mail from the last (days)",
      windowDaysRaw != null && windowDaysRaw > 0 ? windowDaysRaw : 90, "number"
    );
    windowDays.input.min = "1";
    windowDays.input.disabled = allMail;
    syncSet.appendChild(windowDays.field);
    allSwitch.input.addEventListener("change", function () {
      windowDays.input.disabled = allSwitch.input.checked;
    });
    settingsForm.appendChild(syncSet);

    // --- Reading (thread page size) ---
    const readSet = el("fieldset", "bento-fieldset");
    readSet.appendChild(el("legend", null, "Reading"));
    readSet.appendChild(el("p", "bento-field__hint",
      "How many of a conversation's newest messages a thread loads at once. A \"Load older\" control "
        + "at the top pages the rest in on demand, so a very long thread opens fast."));
    const pageSizeRaw = s.thread_page_size;
    const pageSize = textField(
      "set-thread-page-size", "Messages per page",
      pageSizeRaw != null && pageSizeRaw > 0 ? pageSizeRaw : 50, "number"
    );
    pageSize.input.min = "10";
    pageSize.input.max = "500";
    readSet.appendChild(pageSize.field);
    settingsForm.appendChild(readSet);

    // --- Browser extension ---
    const extSet = el("fieldset", "bento-fieldset");
    extSet.appendChild(el("legend", null, "Browser extension"));
    extSet.appendChild(
      el(
        "p",
        "bento-field__hint",
        "The extension reads your open Gmail and Slack tabs and sends them to Bento."
      )
    );
    const dl = el("a", "pf-v6-c-button pf-m-secondary");
    dl.href = "/extension/bento-chrome.zip";
    dl.appendChild(el("span", "pf-v6-c-button__text", "Download the extension"));
    extSet.appendChild(dl);
    const extInfo = el("div", "bento-ext-info");
    extInfo.setAttribute("aria-live", "polite");
    extInfo.appendChild(el("p", "bento-field__hint", "Checking the installed extension…"));
    extSet.appendChild(extInfo);
    // Ask the installed extension to reload itself (and re-run its content scripts) over the
    // long-poll — no visit to chrome://extensions.
    const reloadWrap = el("div", "bento-ext-reload");
    const reloadBtn = el("button", "pf-v6-c-button pf-m-secondary");
    reloadBtn.type = "button";
    reloadBtn.appendChild(el("span", "pf-v6-c-button__text", "Reload extension"));
    const reloadStatus = el("span", "bento-field__hint");
    reloadBtn.addEventListener("click", async function () {
      reloadStatus.textContent = "Asking the extension to reload…";
      try {
        await postJSON("/api/extension/reload", {});
        reloadStatus.textContent =
          "Reload requested. If a browser tab is connected, it'll reload within a few seconds.";
      } catch (err) {
        reloadStatus.textContent = "Couldn't reach Bento to request a reload.";
      }
    });
    reloadWrap.appendChild(reloadBtn);
    reloadWrap.appendChild(reloadStatus);
    extSet.appendChild(reloadWrap);
    const steps = el("ol", "bento-ext-steps");
    [
      "Unzip the download.",
      "Open chrome://extensions and turn on Developer mode.",
      "Load unpacked and choose the bento-chrome folder — or, if it's already installed, click Reload.",
    ].forEach(function (t) {
      steps.appendChild(el("li", null, t));
    });
    extSet.appendChild(steps);
    settingsForm.appendChild(extSet);
    populateExtensionInfo(extInfo);

    // --- Save + confirmation ---
    const actions = el("div", "bento-field");
    const save = el("button", "pf-v6-c-button pf-m-primary");
    save.type = "submit";
    save.appendChild(el("span", "pf-v6-c-button__text", "Save"));
    actions.appendChild(save);
    settingsForm.appendChild(actions);

    const status = el("div", "bento-settings__status");
    status.setAttribute("aria-live", "polite");
    settingsForm.appendChild(status);

    settingsForm.onsubmit = function (e) {
      e.preventDefault();
      const body = {};
      const secs = parseInt(interval.input.value, 10);
      if (!isNaN(secs)) body.sync_interval_seconds = secs;
      if (allSwitch.input.checked) {
        body.sync_window_days = 0;
      } else {
        const days = parseInt(windowDays.input.value, 10);
        if (!isNaN(days) && days >= 1) body.sync_window_days = days;
      }
      const size = parseInt(pageSize.input.value, 10);
      // Clamp to the server's bounds so a stray value can't load a whole giant thread or page one at a time.
      if (!isNaN(size)) body.thread_page_size = Math.max(10, Math.min(size, 500));
      saveSettings(body, status, save);
    };
  }

  function showSettingsStatus(status, kind, message) {
    status.textContent = "";
    status.appendChild(buildAlert(kind, "status", message));
  }

  // PATCH one account's fields and refresh the nav so an enable/disable takes effect at once.
  async function patchAccount(id, body) {
    const resp = await fetch("/api/accounts/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error("account update failed: " + resp.status);
    await loadFolders();
  }

  // Repaint every surface that shows an account's colour after a successful colour save, so a new
  // colour shows at once instead of waiting for a reload. patchAccount -> loadFolders has already
  // refreshed nav and renderSidebar(), so the sidebar dots are done; this covers the rest, all from
  // that one refreshed source: the inbox rows and the open thread read nav via accountColor(), so
  // re-render them in place from the threads already in memory (no refetch); the Settings account
  // list holds its own account objects, so re-fetch and rebuild it from the server.
  function repaintAccountColors() {
    applyCurrentView(); // inbox rows + avatars, from allThreads already loaded
    if (!detailView.hidden && currentThread) renderThread(currentThread.thread_id); // open thread view
    if (!settingsView.hidden && accountsListEl) populateAccounts(accountsListEl); // Settings account list
  }

  // A round colour dot for an account OBJECT (settings rows / detail), using its own stored
  // colour. Colour reaches the DOM only as an inline style on a known-safe swatch, after the
  // #rrggbb is validated — the same safe path accountDot() uses. Never innerHTML, never a class
  // built from the value.
  function accountObjDot(account) {
    const dot = el("span", "bento-account-dot");
    const color = account && account.color;
    dot.style.backgroundColor = /^#[0-9a-fA-F]{6}$/.test(color || "") ? color : "#6a6e73";
    return dot;
  }

  // Human summary of an account's lookback override: null = inherit, 0 = all mail, N = N days.
  function lookbackSummary(lookbackDays) {
    if (lookbackDays == null) return "Lookback: default";
    if (lookbackDays === 0) return "Lookback: all mail";
    return "Lookback: last " + lookbackDays + " day" + (lookbackDays === 1 ? "" : "s");
  }

  // One account row in Settings → Accounts: a clickable button (dot, name, kind, lookback,
  // best-effort last check-in) that opens the per-account detail, plus an enable switch as a
  // sibling so toggling on/off never also opens the detail.
  function accountSettingRow(account, extInfo, healthRow, descriptor) {
    const row = el("div", "bento-account-row");

    const open = el("button", "bento-account-row__open");
    open.type = "button";
    open.appendChild(accountObjDot(account));
    const body = el("div", "bento-account-row__body");
    body.appendChild(el("div", "bento-account-row__title", account.display_name || account.address));
    const meta = el("div", "bento-account-row__meta");
    meta.appendChild(el("span", "bento-account-row__kind-text", bentoAccountKindLabel(account.kind)));
    meta.appendChild(el("span", "bento-account-row__dot-sep", "·"));
    meta.appendChild(el("span", null, lookbackSummary(account.lookback_days)));
    // Last check-in is global (the extension reports one check-in, not per account), shown here
    // best-effort; it's labelled "last check-in" and repeated on every row on purpose.
    if (extInfo && extInfo.last_checkin) {
      meta.appendChild(el("span", "bento-account-row__dot-sep", "·"));
      meta.appendChild(
        el("span", null, "last check-in " + formatDetailDate(extInfo.last_checkin, extInfo.last_checkin))
      );
    }
    body.appendChild(meta);
    open.appendChild(body);
    open.appendChild(el("span", "bento-account-row__chevron", "›"));
    open.addEventListener("click", function () { openAccountDetail(account, healthRow, descriptor); });
    row.appendChild(open);

    const toggle = switchField(
      "set-acct-enabled-" + account.id, "", !!account.enabled
    );
    toggle.input.setAttribute(
      "aria-label", (account.enabled ? "Disable " : "Enable ") + (account.display_name || account.address)
    );
    toggle.input.addEventListener("change", function () {
      patchAccount(account.id, { enabled: toggle.input.checked }).catch(function (err) {
        console.warn("Bento: account toggle failed", err);
        toggle.input.checked = !toggle.input.checked; // revert on failure
      });
    });
    row.appendChild(toggle.wrap);

    // Live health, folded in from the old Source-health panel (a2863): signed-in, tab state, last sync, a
    // quiet/error warning and the descriptor-greyed nudge controls. Full-width below the name+toggle line.
    row.appendChild(accountHealthBlock(account, healthRow, descriptor, { compact: true }));

    return row;
  }

  // Fill Settings → Accounts: the detected-but-unapproved accounts first, each with Approve / Dismiss,
  // then the approved list; extension-info gives each row its last check-in.
  //
  // On a phone it was the two round-trips, not the 37 ms server, that made this screen take seconds (a2857).
  // So paint the last-known accounts from the per-device cache at once, run both fetches in PARALLEL
  // (extension-info no longer waits on the accounts listing), and repaint when they land. The cache is the
  // same localStorage uiState that holds the source declarations (#140) -- synchronous, so the first paint
  // costs no round-trip.
  async function populateAccounts(container) {
    const cached = uiState.accounts;
    const cachedHealth = uiState.sourceHealth;
    if (cached) {
      renderAccountsList(
        container, cached.accounts || [], cached.pending || [], null,
        (cachedHealth && cachedHealth.health) || [], (cachedHealth && cachedHealth.descriptors) || []
      );
    }
    const accountsReq = fetch("/api/accounts", { headers: { Accept: "application/json" } })
      .then(function (resp) { if (!resp.ok) throw new Error("HTTP " + resp.status); return resp.json(); });
    const extReq = getJSON("/api/extension-info").catch(function (err) {
      console.warn("Bento: loading extension info failed", err);
      return null;
    });
    // Source capabilities (/api/sources) and live health (/api/sources/health) now paint INTO each account
    // row, so the old standalone Source-health panel is gone (a2863). Both best-effort and in parallel: a
    // row still shows its account fields if either is missing. Capabilities come from the descriptor, never
    // a source name (spec 003). The health cache keeps the first paint instant, like the accounts one (a2857).
    const srcReq = getJSON("/api/sources").catch(function (err) {
      console.warn("Bento: loading source descriptors failed", err);
      return null;
    });
    const healthReq = getJSON("/api/sources/health").catch(function (err) {
      console.warn("Bento: loading source health failed", err);
      return null;
    });
    let listing;
    try {
      listing = (await accountsReq) || {};
    } catch (err) {
      console.warn("Bento: /api/accounts unavailable", err);
      if (!cached) { // a stale cached list beats replacing it with "Couldn't load"; only a cold cache shows the error
        container.textContent = "";
        container.appendChild(el("p", "bento-field__hint", "Couldn't load accounts."));
      }
      return;
    }
    const extInfo = await extReq;
    const accounts = listing.accounts || [];
    const pending = listing.pending || [];
    uiState.accounts = { accounts: accounts, pending: pending };
    persistUiState();
    // Paint the fresh accounts as soon as accounts + extension-info are in, reusing whatever health we last
    // cached, so a slow or stalled /api/sources(/health) can't gate showing the account data itself. The
    // health requests stay independent and fold into the rows when they land below.
    const priorHealth = uiState.sourceHealth || {};
    renderAccountsList(
      container, accounts, pending, extInfo, priorHealth.health || [], priorHealth.descriptors || []
    );
    const [sources, healthView] = await Promise.all([srcReq, healthReq]);
    // A failed best-effort request resolved to null (its catch); keep the PRIOR cached list for that one
    // rather than wiping it to [] — a transient failure must not drop shown health or, worse, disable the
    // nudge controls by losing descriptors. A SUCCESS replaces the cache, even with an empty list.
    const descriptors = sources ? (sources.sources || []) : (priorHealth.descriptors || []);
    const health = healthView ? (healthView.health || []) : (priorHealth.health || []);
    uiState.sourceHealth = { health: health, descriptors: descriptors };
    persistUiState();
    renderAccountsList(container, accounts, pending, extInfo, health, descriptors);
  }

  // Paint the accounts list into `container` -- for the instant cached paint and again when the fetches
  // land (a2857). The approved rows show `extInfo`'s last check-in; the cached paint passes null for it.
  function renderAccountsList(container, accounts, pending, extInfo, health, descriptors) {
    container.textContent = "";
    // Join health to accounts by address, and descriptors (capabilities) by driver, so each row carries
    // its own live status and the greying policy for its nudge controls (a2863).
    const healthByAddress = {};
    (health || []).forEach(function (row) { if (row && row.account) healthByAddress[row.account] = row; });
    const byDriver = {};
    (descriptors || []).forEach(function (d) { if (d && d.id) byDriver[d.id] = d; });
    // A new account stores nothing until approved; a dismissed one never comes back here.
    if (pending.length) {
      const section = el("div", "bento-accounts__pending");
      section.appendChild(el("p", "bento-accounts__pending-heading", "Detected — waiting for your approval"));
      pending.forEach(function (a) {
        const row = el("div", "bento-account-row bento-account-row--pending");
        row.appendChild(accountObjDot(a));
        const body = el("div", "bento-account-row__body");
        body.appendChild(el("div", "bento-account-row__title", a.display_name || a.address));
        const meta = el("div", "bento-account-row__meta");
        meta.appendChild(el("span", "bento-account-row__kind-text", bentoAccountKindLabel(a.kind)));
        meta.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        meta.appendChild(el("span", null, a.address));
        body.appendChild(meta);
        row.appendChild(body);
        const approve = el("button", "pf-v6-c-button pf-m-primary pf-m-small");
        approve.type = "button";
        approve.appendChild(el("span", "pf-v6-c-button__text", "Approve"));
        const dismiss = el("button", "pf-v6-c-button pf-m-secondary pf-m-small");
        dismiss.type = "button";
        dismiss.appendChild(el("span", "pf-v6-c-button__text", "Dismiss"));
        // patchAccount refreshes the nav; re-fill this list so the row moves or disappears.
        function decide(status) {
          approve.disabled = true;
          dismiss.disabled = true;
          patchAccount(a.id, { status: status })
            .then(function () { return populateAccounts(container); })
            .catch(function (err) {
              console.warn("Bento: account " + status + " failed", err);
              approve.disabled = false;
              dismiss.disabled = false;
            });
        }
        approve.addEventListener("click", function () { decide("approved"); });
        dismiss.addEventListener("click", function () { decide("dismissed"); });
        row.appendChild(approve);
        row.appendChild(dismiss);
        section.appendChild(row);
      });
      container.appendChild(section);
    }
    if (!accounts.length && !pending.length) {
      container.appendChild(
        el("p", "bento-field__hint", "No accounts yet — open Gmail or Slack with the extension on.")
      );
      return;
    }
    accounts.forEach(function (a) {
      const row = healthByAddress[a.address] || null;
      const descriptor = byDriver[(row && row.driver) || a.driver || a.kind] || null;
      container.appendChild(accountSettingRow(a, extInfo, row, descriptor));
    });
  }

  // Open Settings → Accounts → <name> over the Settings overlay. The health row + descriptor are passed
  // through so the dialog can show the SAME live status at the top as the account's row (a2863).
  function openAccountDetail(account, healthRow, descriptor) {
    accountDetailTitle.textContent = account.display_name || account.address;
    renderAccountDetail(account, healthRow, descriptor);
    openOverlay(accountDetailView, accountDetailPanel);
  }

  // --- Per-account health (folded into the Accounts list, a2863) ------------
  // The recovery controls, in server action order. Each is greyed by the SAME descriptor-driven policy
  // the server enforces (bentoSourceControlReason mirrors _control_refusal), so a forbidden control is never
  // POSTed and shows its reason; the allowed ones POST to /api/sources/<id>/control (spec 003 S9a/D3).
  const SOURCE_CONTROLS = [
    ["read_now", "Read now"], ["wake", "Wake"], ["reattach", "Re-attach"],
    ["open_tab", "Open a tab"], ["close_duplicates", "Close duplicates"],
  ];

  // A health time as local time, "never" when empty/unparseable.
  function sourceHealthTime(iso) {
    if (!iso) return "never";
    const d = new Date(iso);
    return isNaN(d.getTime()) ? "never"
      : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  // Plain words for a tab state / sign-in state, so no raw code reaches the card.
  function sourceTabStateLabel(state) {
    const words = {
      awake: "open and awake", asleep: "asleep", frozen: "frozen", closed: "closed",
      absent: "no tab open", silent: "open but not answering", refused: "refused to load",
    };
    return words[state] || "unknown";
  }
  function sourceSignInLabel(state) {
    if (state === "yes") return "yes";
    if (state === "no") return "no";
    if (state === "other") return "another account";
    return "unknown";
  }

  // POST one control; on 200 a brief ok, on non-200 the server's own {error} (so a 409 shows the policy
  // reason even if the UI were bypassed). fetch directly, not postJSON2, so the error body is read.
  function postSourceControl(accountId, action, statusEl) {
    fetch("/api/sources/" + encodeURIComponent(accountId) + "/control", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ action: action }),
    }).then(function (resp) {
      // The endpoint always answers JSON: 200 {ok} or 409 {error} (its policy reason).
      return resp.json().then(function (reply) {
        if (resp.ok) showSettingsStatus(statusEl, "success", "Done.");
        else showSettingsStatus(statusEl, "danger", (reply && reply.error) || ("Couldn't do that (HTTP " + resp.status + ")."));
      });
    }).catch(function (err) {
      console.warn("Bento: source control failed", err);
      showSettingsStatus(statusEl, "danger", "Couldn't reach Bento.");
    });
  }

  // One account's live health, folded in from the old Source-health panel (a2863): the acceptance fields
  // in plain words — signed in, tab state, last sync — then a quiet/error warning, then the recovery
  // controls (forbidden ones greyed with their reason). `healthRow` is this account's /api/sources/health
  // row, or null when nothing has reported yet; `descriptor` its /api/sources capabilities (never a source
  // name). `compact` (the Accounts row) drops the extra waiting/last-stored detail the dialog keeps. The
  // control greying and open-state wording read the descriptor via the bento* globals, which — unlike the
  // bare names — actually resolve in the browser's shared script scope.
  function accountHealthBlock(account, healthRow, descriptor, opts) {
    const compact = !!(opts && opts.compact);
    const wrap = el("div", "bento-account-health" + (compact ? " bento-account-health--compact" : ""));
    const statusEl = el("div", "bento-settings__status");
    statusEl.setAttribute("aria-live", "polite");
    if (!healthRow) {
      wrap.appendChild(el("p", "bento-field__hint", "No status yet — open its tab with the extension on."));
      wrap.appendChild(statusEl);
      return wrap;
    }

    wrap.appendChild(el("p", "bento-account-health__line",
      "Signed in: " + sourceSignInLabel(healthRow.signed_in)
        + " · Tab: " + sourceTabStateLabel(healthRow.tab_state)
        + " · Last synced " + sourceHealthTime(healthRow.last_read_at)));
    if (!compact) {
      wrap.appendChild(el("p", "bento-field__hint",
        "Last stored " + sourceHealthTime(healthRow.last_stored_at)
          + " · Waiting: " + (healthRow.queued || 0) + " queued · " + (healthRow.held || 0)
          + " held · " + (healthRow.failed || 0) + " failed"));
    }
    if (healthRow.quiet) wrap.appendChild(el("p", "bento-account-health__quiet", "No sync in a while"));
    const openLabel = bentoOpenStateLabel(
      healthRow.open_state, healthRow.open_attempts, descriptor && descriptor.recovery && descriptor.recovery.open_cap);
    if (openLabel) wrap.appendChild(el("p", "bento-field__hint", openLabel));
    if (healthRow.last_error) wrap.appendChild(el("p", "bento-account-health__error", healthRow.last_error));

    const controls = el("div", "bento-account-health__controls");
    SOURCE_CONTROLS.forEach(function (pair) {
      const action = pair[0];
      const btn = el("button", "pf-v6-c-button pf-m-secondary pf-m-small");
      btn.type = "button";
      btn.appendChild(el("span", "pf-v6-c-button__text", pair[1]));
      const reason = bentoSourceControlReason(action, descriptor, healthRow.url_key);
      if (reason || account.id == null) {
        btn.disabled = true;
        btn.title = reason || "No account known for this source yet";
      } else {
        btn.addEventListener("click", function () { postSourceControl(account.id, action, statusEl); });
      }
      controls.appendChild(btn);
    });
    wrap.appendChild(controls);
    wrap.appendChild(statusEl);
    return wrap;
  }

// Test-only surface (node), same guard as app-settings-detail.js.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { populateAccounts, renderAccountsList, accountSettingRow, accountHealthBlock };
}

  // Build the per-account detail form: editable display name, colour, enabled; a 3-mode Lookback
  // control; a read-only model-routing line; a Resync button; and clearly-inert placeholders for
  // fields with no backend yet.
