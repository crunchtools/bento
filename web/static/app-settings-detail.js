// Bento web app — settings: per-account detail, connectors, extension info and save. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // "learning" means the page isn't known yet: an empty url. A single-URL driver is filled at
  // creation, so only a driver that learns its page from the open tab is ever empty here -- no need
  // to name which (spec 003 unified-path rule: the UI branches on state, never on the driver).
  function accountSourceView(account) {
    const driver = (account && (account.driver || account.kind)) || "";
    const url = (account && account.url) || "";
    const learning = !url;
    return {
      driver: driver,
      url: url,
      example: (account && account.url_example) || "",
      pattern: (account && account.url_pattern) || "",
      learning: learning,
    };
  }

  // The PATCH body for a source-URL edit, or null for a no-op (unchanged after trimming), so the
  // trim/no-op decision is testable without a DOM. '' is a real change: it clears the URL to unlearned.
  function accountUrlPayload(account, rawValue) {
    const value = (rawValue || "").trim();
    if (value === ((account && account.url) || "")) return null;
    return { url: value };
  }

  // Shown when the server refuses a source URL because it does not match the driver's pattern.
  function accountUrlError(account) {
    return "That address doesn't match this source — it should look like "
      + ((account && account.url_example) || "its page") + ".";
  }

  // Source descriptors (GET /api/sources), fetched once and cached for the page. The account detail
  // reads mirror_setting / mirror_actions / label from them, never a source name (spec 003 unified path).
  let bentoSourceDescriptors = null;
  function loadSourceDescriptor(driver) {
    const all = bentoSourceDescriptors
      ? Promise.resolve(bentoSourceDescriptors)
      : getJSON("/api/sources").then(function (data) {
          bentoSourceDescriptors = (data && data.sources) || [];
          return bentoSourceDescriptors;
        });
    // Let a fetch failure propagate so the caller can show an unavailable state, instead of swallowing
    // it to null (which would read as "this source has no toggle" and leave the user no reason why).
    return all.then(function (list) {
      return (list || []).filter(function (d) { return d.id === driver; })[0] || null;
    });
  }

  // The per-driver "mirror archive & read" toggle, for any source whose descriptor declares a
  // mirror_setting AND mirrored actions (Google Messages, Messenger). Gmail keeps its own @-label block;
  // Slack/LinkedIn get nothing. Three states map to settings[key] {enabled, dry_run}: Off / Dry run / On.
  // Dry run PROBES the control it would click without clicking; On clicks for real; a bin archives at the
  // source, never deletes. Appended into `anchor` so an async descriptor fetch keeps it in render order.
  function renderMirrorToggle(anchor, descriptor, account, status) {
    const key = mirrorToggleSetting(descriptor);
    if (!key) return;
    const mirSet = el("fieldset", "bento-fieldset");
    mirSet.appendChild(el("legend", null, "Mirror archive & read to " + descriptor.label));
    mirSet.appendChild(el("p", "bento-field__hint",
      "When you archive, bin or mark a conversation read in Bento, do the same in the " + descriptor.label
        + " tab you have open. Binning archives there — it never deletes, and never sends. Dry run only "
        + "finds and reports the control it would click, so the selectors can be checked before any real click."));
    const mirField = el("div", "bento-field");
    const mirLabel = el("label", null, "Mode");
    mirLabel.setAttribute("for", "acct-detail-mirror");
    mirField.appendChild(mirLabel);
    const mirCtl = el("span", "pf-v6-c-form-control");
    const mirSel = el("select");
    mirSel.id = "acct-detail-mirror";
    [["off", "Off"], ["dry", "Dry run"], ["on", "On"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      mirSel.appendChild(opt);
    });
    mirCtl.appendChild(mirSel);
    mirField.appendChild(mirCtl);
    mirSet.appendChild(mirField);
    mirSel.value = mirrorSelection((appSettings && appSettings[key]) || { enabled: false, dry_run: true });
    mirSel.addEventListener("change", function () {
      const body = {}; // computed keys are avoided elsewhere in this file (see saveRole)
      body[key] = mirrorTristate(mirSel.value);
      patchSettings(body, status);
    });

    // Recent dry-run probes, only for a driver whose server exposes a log. A display concern, so a small
    // driver->endpoint map is acceptable; Messenger has no such endpoint yet, so its toggle shows no log.
    const logEndpoints = { messages: "/api/messages-mirror/recent" };
    const logUrl = logEndpoints[descriptor.id];
    if (logUrl) {
      const msgRecent = el("div", "bento-label-mirror-log");
      mirSet.appendChild(msgRecent);
      getJSON(logUrl + "?account=" + encodeURIComponent(account.address))
        .then(function (data) {
          const rows = (data && data.recent) || [];
          msgRecent.textContent = "";
          if (!rows.length) {
            msgRecent.appendChild(el("p", "bento-field__hint",
              "No dry-run probes yet — turn on Dry run, then archive or bin a text and this shows the "
                + "control it would click."));
            return;
          }
          msgRecent.appendChild(el("p", "bento-field__hint", "Recently it would click:"));
          const ul = el("ul", "bento-label-mirror-log__list");
          rows.forEach(function (r) {
            const p = r.probe || {};
            const subj = r.subject || "(conversation)";
            let what;
            if (p.verb) {
              what = "would " + (p.verb === "archive" ? "archive" : p.verb === "read" ? "mark read" : "mark unread")
                + (p.role ? " (a " + p.role + ")" : "");
            } else if (p.found) {
              what = "found a control that is NOT on the allow-list — refused, won't click";
            } else {
              what = "no matching control found";
            }
            ul.appendChild(el("li", null, what + " — " + subj));
          });
          msgRecent.appendChild(ul);
        })
        .catch(function (err) { console.warn("Bento: mirror log fetch failed", err); /* non-fatal: informational */ });
    }
    anchor.appendChild(mirSet);
  }

  function renderAccountDetail(account) {
    accountDetailForm.textContent = "";
    accountDetailForm.onsubmit = function (e) { e.preventDefault(); };

    const status = el("div", "bento-settings__status");
    status.setAttribute("aria-live", "polite");

    // --- Identity: display name + colour + enabled ---
    const idSet = el("fieldset", "bento-fieldset");
    idSet.appendChild(el("legend", null, account.address));

    const name = textField("acct-detail-name", "Display name", account.display_name || "");
    name.input.addEventListener("change", function () {
      const value = name.input.value.trim();
      if (!value) { name.input.value = account.display_name || ""; return; }
      patchAccount(account.id, { display_name: value })
        .then(function () {
          account.display_name = value;
          accountDetailTitle.textContent = value;
          showSettingsStatus(status, "success", "Saved.");
        })
        .catch(function (err) { console.warn("Bento: saving account name failed", err); showSettingsStatus(status, "danger", "Couldn't save the name."); });
    });
    idSet.appendChild(name.field);

    const colorField = el("div", "bento-field");
    const colorLabel = el("label", null, "Colour");
    colorLabel.setAttribute("for", "acct-detail-color");
    colorField.appendChild(colorLabel);
    const color = el("input", "bento-account-row__color");
    color.id = "acct-detail-color";
    color.type = "color";
    color.value = /^#[0-9a-fA-F]{6}$/.test(account.color || "") ? account.color : "#0066cc";
    color.addEventListener("change", function () {
      patchAccount(account.id, { color: color.value })
        .then(function () { account.color = color.value; repaintAccountColors(); showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) { console.warn("Bento: saving account colour failed", err); showSettingsStatus(status, "danger", "Couldn't save the colour."); });
    });
    colorField.appendChild(color);
    idSet.appendChild(colorField);

    const enabled = switchField("acct-detail-enabled", "Enabled", !!account.enabled);
    enabled.input.addEventListener("change", function () {
      patchAccount(account.id, { enabled: enabled.input.checked })
        .then(function () { account.enabled = enabled.input.checked; })
        .catch(function (err) {
          console.warn("Bento: toggling account failed", err);
          enabled.input.checked = !enabled.input.checked;
          showSettingsStatus(status, "danger", "Couldn't change the toggle.");
        });
    });
    const enabledField = el("div", "bento-field");
    enabledField.appendChild(enabled.wrap);
    idSet.appendChild(enabledField);
    accountDetailForm.appendChild(idSet);

    // --- Source: the driver that synced this account, and the exact page it syncs from (spec 003, a2849).
    //     The driver is set by detection and shown read-only; the URL is editable and validated on the
    //     server against the driver's pattern — a 400 is surfaced and the field reverts. ---
    const srcView = accountSourceView(account);
    const srcSet = el("fieldset", "bento-fieldset");
    srcSet.appendChild(el("legend", null, "Source"));

    const driverField = textField("acct-detail-driver", "Service", "");
    driverField.input.value = bentoAccountKindLabel(account.driver || account.kind);
    driverField.input.disabled = true;
    srcSet.appendChild(driverField.field);

    const urlField = textField("acct-detail-url", "Page it syncs from", account.url || "", "url");
    const urlInput = urlField.input;
    urlInput.placeholder = account.url_example || "";
    urlInput.addEventListener("change", function () {
      const body = accountUrlPayload(account, urlInput.value);
      if (!body) return;
      patchAccount(account.id, body)
        .then(function () { account.url = body.url; showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) {
          urlInput.value = account.url || "";
          console.warn("Bento: saving account URL failed", err);
          showSettingsStatus(status, "danger", accountUrlError(account));
        });
    });
    srcSet.appendChild(urlField.field);

    srcSet.appendChild(el("p", "bento-field__hint", srcView.learning
      ? "Learned automatically from the open tab."
      : "Must look like: " + (account.url_example || "")
        + (account.url_pattern ? " (" + account.url_pattern + ")" : "")));
    accountDetailForm.appendChild(srcSet);

    // --- Lookback: 3 modes mapping to lookback_days null / 0 / N ---
    const lbSet = el("fieldset", "bento-fieldset");
    lbSet.appendChild(el("legend", null, "Lookback"));
    lbSet.appendChild(
      el("p", "bento-field__hint", "How far back to sync this account. Overrides the global window.")
    );
    const modeField = el("div", "bento-field");
    const modeLabel = el("label", null, "Mode");
    modeLabel.setAttribute("for", "acct-detail-lookback-mode");
    modeField.appendChild(modeLabel);
    const modeCtl = el("span", "pf-v6-c-form-control");
    const mode = el("select");
    mode.id = "acct-detail-lookback-mode";
    [["default", "Use default"], ["all", "All mail"], ["days", "Last N days"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      mode.appendChild(opt);
    });
    modeCtl.appendChild(mode);
    modeField.appendChild(modeCtl);
    lbSet.appendChild(modeField);

    const days = textField(
      "acct-detail-lookback-days", "Days",
      account.lookback_days != null && account.lookback_days > 0 ? account.lookback_days : 30, "number"
    );
    days.input.min = "1";
    lbSet.appendChild(days.field);

    // Initial mode from the stored value: null = default, 0 = all, N = days.
    const initialMode = account.lookback_days == null ? "default" : (account.lookback_days === 0 ? "all" : "days");
    mode.value = initialMode;
    days.field.hidden = initialMode !== "days";

    function saveLookback() {
      let value;
      if (mode.value === "default") value = null;
      else if (mode.value === "all") value = 0;
      else {
        const n = parseInt(days.input.value, 10);
        if (isNaN(n) || n < 1) { showSettingsStatus(status, "danger", "Enter a number of days (1 or more)."); return; }
        value = n;
      }
      patchAccount(account.id, { lookback_days: value })
        .then(function () { account.lookback_days = value; showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) { console.warn("Bento: saving lookback failed", err); showSettingsStatus(status, "danger", "Couldn't save the lookback."); });
    }
    mode.addEventListener("change", function () {
      days.field.hidden = mode.value !== "days";
      saveLookback();
    });
    days.input.addEventListener("change", function () { if (mode.value === "days") saveLookback(); });
    accountDetailForm.appendChild(lbSet);

    // --- Default reading tab ---
    const tabSet = el("fieldset", "bento-fieldset");
    tabSet.appendChild(el("legend", null, "Reading"));
    tabSet.appendChild(el("p", "bento-field__hint",
      "Which tab a conversation opens on. Summaries read poorly for chat, so Slack defaults to Original."));
    const tabField = el("div", "bento-field");
    const tabLabel = el("label", null, "Open messages on");
    tabLabel.setAttribute("for", "acct-detail-default-tab");
    tabField.appendChild(tabLabel);
    const tabCtl = el("span", "pf-v6-c-form-control");
    const tabSel = el("select");
    tabSel.id = "acct-detail-default-tab";
    [["summary", "Summary"], ["original", "Original"]].forEach(function (pair) {
      const opt = el("option", null, pair[1]);
      opt.value = pair[0];
      tabSel.appendChild(opt);
    });
    tabCtl.appendChild(tabSel);
    tabField.appendChild(tabCtl);
    tabSet.appendChild(tabField);
    // Effective current value: the saved override, else the kind default (chat=original, else summary).
    tabSel.value = (account.default_tab === "summary" || account.default_tab === "original")
      ? account.default_tab
      : (bentoIsChatSource(account.kind) ? "original" : "summary");
    tabSel.addEventListener("change", function () {
      patchAccount(account.id, { default_tab: tabSel.value })
        .then(function () {
          account.default_tab = tabSel.value;
          accountTabs[account.address] = tabSel.value;
          showSettingsStatus(status, "success", "Saved.");
        })
        .catch(function (err) { console.warn("Bento: saving reading tab failed", err); showSettingsStatus(status, "danger", "Couldn't save the reading tab."); });
    });
    accountDetailForm.appendChild(tabSet);

    // --- Newsletter nuggets (per account) ---
    const nlSet = el("fieldset", "bento-fieldset");
    nlSet.appendChild(el("legend", null, "Newsletter nuggets"));
    nlSet.appendChild(el("p", "bento-field__hint",
      "Newsletters get a summary of what matters to you, and the key facts are saved to your memory "
        + "server (each with an Undo). Only newsletters that arrive after you turn this on are done "
        + "automatically; an older one is done when you open its Summary tab."));
    const nlOn = switchField("acct-detail-nuggets", "Newsletter nuggets", !!account.newsletter_nuggets);
    nlOn.input.addEventListener("change", function () {
      patchAccount(account.id, { newsletter_nuggets: nlOn.input.checked })
        .then(function () { account.newsletter_nuggets = nlOn.input.checked; showSettingsStatus(status, "success", "Saved."); })
        .catch(function (err) {
          console.warn("Bento: toggling newsletter nuggets failed", err);
          nlOn.input.checked = !nlOn.input.checked;
          showSettingsStatus(status, "danger", "Couldn't change the toggle.");
        });
    });
    const nlField = el("div", "bento-field");
    nlField.appendChild(nlOn.wrap);
    nlSet.appendChild(nlField);
    nlSet.appendChild(el("p", "bento-field__hint", account.memory_status
      ? "Nuggets won't be saved: " + account.memory_status + "."
      : "Saving to a " + account.memory_side + " memory server."));
    nlSet.appendChild(el("p", "bento-field__hint",
      account.memory_server ? "This account uses its own memory server:" : "This account uses the Bento-wide "
        + "default (Settings → Newsletter memory). To give it its own, fill this in:"));
    nlSet.appendChild(memoryServerForm("acct-mem", account.memory_server || { side: account.memory_side },
      function (server) {
        patchAccount(account.id, { memory_server: server })
          .then(function () { account.memory_server = server; showSettingsStatus(status, "success", "Saved."); })
          .catch(function (err) { console.warn("Bento: saving memory server failed", err); showSettingsStatus(status, "danger", "Couldn't save the memory server."); });
      },
      function () {
        patchAccount(account.id, { memory_server: null })
          .then(function () { account.memory_server = null; showSettingsStatus(status, "success", "Using the default."); })
          .catch(function (err) { console.warn("Bento: clearing memory server failed", err); showSettingsStatus(status, "danger", "Couldn't clear it."); });
      }));
    accountDetailForm.appendChild(nlSet);

    // --- AI models (per account) ---
    // The provider is fixed by the account (server-classified, fail-closed) and shown read-only: Red Hat
    // on Vertex, personal on OpenRouter. The Summarizer and Drafter models come from
    // GET /api/models?account=<address> — only the models that provider can actually serve, with price.
    const aiSet = el("fieldset", "bento-fieldset");
    aiSet.appendChild(el("legend", null, "AI models"));
    const provider = account.provider || accountProvider(account.address);
    const keyPresent = provider === "openrouter"
      ? account.openrouter_key_present === true
      : true;
    const provRow = el("div", "bento-field");
    provRow.appendChild(el("label", null, "Provider"));
    provRow.appendChild(el("p", "bento-field__hint", providerLabel(provider)));
    aiSet.appendChild(provRow);

    if (provider === "openrouter" && !keyPresent) {
      // No key yet: nothing to pick, and AI is off for this account until one is added.
      aiSet.appendChild(el("p", "bento-field__hint", "Add an OpenRouter key to enable summaries."));
      accountDetailForm.appendChild(aiSet);
    } else {
      const sumRole = selectField("acct-detail-summarizer", "Summarizer model");
      const draftRole = selectField("acct-detail-drafter", "Drafter model");
      [sumRole.input, draftRole.input].forEach(function (sel) {
        sel.disabled = true;
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "Loading models…";
        sel.appendChild(o);
      });
      aiSet.appendChild(el("p", "bento-field__hint",
        "Summarizer runs on every thread (keep it cheap); Drafter writes replies. "
          + "Default picks the newest model this provider serves."));
      aiSet.appendChild(sumRole.field);
      aiSet.appendChild(draftRole.field);
      accountDetailForm.appendChild(aiSet);

      // PATCH one model role; a 400 means the server rejected the pick as the wrong provider for this
      // account (the fail-closed rule) — surface it and revert the dropdown rather than leaving it wrong.
      function saveRole(field, value, selectEl, previous) {
        fetch("/api/accounts/" + encodeURIComponent(account.id), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify((function () { const b = {}; b[field] = value; return b; })()),
        }).then(function (resp) {
          if (resp.status === 400) {
            if (selectEl) selectEl.value = previous;
            showSettingsStatus(status, "danger", "That model isn't available for this account's provider.");
            return;
          }
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          account[field] = value;
          showSettingsStatus(status, "success", "Saved.");
        }).catch(function (err) {
          console.warn("Bento: saving model failed", err);
          if (selectEl) selectEl.value = previous;
          showSettingsStatus(status, "danger", "Couldn't save the model.");
        });
      }

      getJSON("/api/models?account=" + encodeURIComponent(account.address)).then(function (data) {
        const models = (data && data.models) || [];
        if (!models.length) {
          [sumRole.input, draftRole.input].forEach(function (sel) {
            sel.textContent = "";
            const o = document.createElement("option");
            o.textContent = "No models available";
            sel.appendChild(o);
          });
          return;
        }
        populateRoleSelect(sumRole.input, models, account.summarizer_model || "");
        populateRoleSelect(draftRole.input, models, account.drafter_model || "");
        sumRole.input.disabled = false;
        draftRole.input.disabled = false;
        sumRole.input.addEventListener("change", function () {
          saveRole("summarizer_model", sumRole.input.value, sumRole.input, account.summarizer_model || "");
        });
        draftRole.input.addEventListener("change", function () {
          saveRole("drafter_model", draftRole.input.value, draftRole.input, account.drafter_model || "");
        });
      }).catch(function (err) {
        console.warn("Bento: loading models failed", err);
        [sumRole.input, draftRole.input].forEach(function (sel) {
          sel.textContent = "";
          const o = document.createElement("option");
          o.textContent = "Couldn't load models";
          sel.appendChild(o);
        });
      });
    }

    // --- Clean up @ labels in Gmail (item 6) ---
    // Only for Red Hat Gmail (the account that carries the @-triage labels); personal Gmail has none.
    // Three states map to settings.gmail_label_mirror {enabled, dry_run}: Off / Dry run / On.
    if (account.kind === "gmail" && provider !== "openrouter") {
      const mirSet = el("fieldset", "bento-fieldset");
      mirSet.appendChild(el("legend", null, "Clean up @ labels in Gmail"));
      mirSet.appendChild(el("p", "bento-field__hint",
        "When you archive or file a thread under a customer label in Bento, also remove its "
          + "@Action / @Waiting / @Read / @FYI labels in Gmail. Dry run only logs what it would do."));
      const mirField = el("div", "bento-field");
      const mirLabel = el("label", null, "Mode");
      mirLabel.setAttribute("for", "acct-detail-label-mirror");
      mirField.appendChild(mirLabel);
      const mirCtl = el("span", "pf-v6-c-form-control");
      const mirSel = el("select");
      mirSel.id = "acct-detail-label-mirror";
      [["off", "Off"], ["dry", "Dry run"], ["on", "On"]].forEach(function (pair) {
        const opt = el("option", null, pair[1]);
        opt.value = pair[0];
        mirSel.appendChild(opt);
      });
      mirCtl.appendChild(mirSel);
      mirField.appendChild(mirCtl);
      mirSet.appendChild(mirField);

      const m = (appSettings && appSettings.gmail_label_mirror) || { enabled: true, dry_run: true };
      mirSel.value = !m.enabled ? "off" : (m.dry_run === false ? "on" : "dry");
      mirSel.addEventListener("change", function () {
        const v = mirSel.value;
        const cfg = v === "off" ? { enabled: false, dry_run: true }
          : v === "on" ? { enabled: true, dry_run: false }
          : { enabled: true, dry_run: true };
        patchSettings({ gmail_label_mirror: cfg }, status);
      });

      // Recent dry-run "would strip" lines, so Scott can see what On would do before flipping it.
      const recent = el("div", "bento-label-mirror-log");
      mirSet.appendChild(recent);
      getJSON("/api/label-mirror/recent?account=" + encodeURIComponent(account.address))
        .then(function (data) {
          const rows = (data && data.recent) || [];
          recent.textContent = "";
          if (!rows.length) {
            recent.appendChild(el("p", "bento-field__hint",
              "No dry-run cases yet — archive or file a thread and this shows what it would have stripped."));
            return;
          }
          recent.appendChild(el("p", "bento-field__hint", "Recently it would have stripped:"));
          const ul = el("ul", "bento-label-mirror-log__list");
          rows.forEach(function (r) {
            const subj = r.subject || "(no subject)";
            const li = el("li", null, (r.labels || []).join(", ") + " — " + subj);
            ul.appendChild(li);
          });
          recent.appendChild(ul);
        })
        .catch(function (err) { console.warn("Bento: label-mirror log fetch failed", err); /* non-fatal: the log is informational */ });
      accountDetailForm.appendChild(mirSet);
    }

    // --- Mirror archive & read back to the source's own controls (spec 003 S9a/D2) ---
    // Descriptor-driven, replacing the old Messages-only gate: the toggle renders for any driver whose
    // descriptor declares a mirror_setting AND mirrored actions. An anchor keeps it in render order while
    // the descriptor fetch resolves (Gmail's own @-label block above is untouched).
    const mirrorAnchor = el("div");
    accountDetailForm.appendChild(mirrorAnchor);
    loadSourceDescriptor(account.driver || account.kind)
      .then(function (descriptor) { renderMirrorToggle(mirrorAnchor, descriptor, account, status); })
      .catch(function (err) {
        console.warn("Bento: /api/sources fetch failed", err);
        mirrorAnchor.textContent = "";
        mirrorAnchor.appendChild(
          el("p", "bento-field__hint", "Mirror settings unavailable — couldn't load source descriptors."),
        );
      });

    // --- Actions: Resync now ---
    const actSet = el("fieldset", "bento-fieldset");
    actSet.appendChild(el("legend", null, "Actions"));
    const resyncBtn = el("button", "pf-v6-c-button pf-m-secondary");
    resyncBtn.type = "button";
    resyncBtn.appendChild(el("span", "pf-v6-c-button__text", "Resync now"));
    // Queues a full sweep for this account; the worker runs it on the next long-poll.
    resyncBtn.addEventListener("click", function () {
      resyncBtn.disabled = true;
      postJSON("/api/sweep", { account: account.address, full: true })
        .then(function () { showSettingsStatus(status, "success", "Sweep queued."); })
        .catch(function (err) { console.warn("Bento: account resync request failed", err); showSettingsStatus(status, "danger", "Couldn't request a resync."); })
        .finally(function () { resyncBtn.disabled = false; });
    });
    actSet.appendChild(resyncBtn);

    // --- Delete account: Bento-only (Gmail and Slack are untouched), behind an inline two-step
    //     confirmation that names what goes. A re-detected address comes back pending. ---
    const delWrap = el("div", "bento-field");
    const delBtn = el("button", "pf-v6-c-button pf-m-danger bento-account-delete__trigger");
    delBtn.type = "button";
    delBtn.appendChild(el("span", "pf-v6-c-button__text", "Delete account"));
    const confirmBox = el("div", "bento-account-delete__confirm");
    confirmBox.hidden = true;
    const msgCount = account.message_count || 0;
    confirmBox.appendChild(el("p", null,
      "Delete " + (account.display_name || account.address) + " and its " + msgCount
        + (msgCount === 1 ? " message" : " messages") + " from Bento? This does not touch Gmail or Slack."));
    const confirmBtns = el("div", "bento-account-delete__buttons");
    const delYes = el("button", "pf-v6-c-button pf-m-danger");
    delYes.type = "button";
    delYes.appendChild(el("span", "pf-v6-c-button__text", "Delete"));
    const delNo = el("button", "pf-v6-c-button pf-m-link");
    delNo.type = "button";
    delNo.appendChild(el("span", "pf-v6-c-button__text", "Cancel"));
    confirmBtns.appendChild(delYes);
    confirmBtns.appendChild(delNo);
    confirmBox.appendChild(confirmBtns);
    delBtn.addEventListener("click", function () { delBtn.hidden = true; confirmBox.hidden = false; });
    delNo.addEventListener("click", function () { confirmBox.hidden = true; delBtn.hidden = false; });
    delYes.addEventListener("click", function () {
      delYes.disabled = true;
      delNo.disabled = true;
      fetch("/api/accounts/" + encodeURIComponent(account.id), { method: "DELETE" })
        .then(function (resp) {
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          closeOverlay(accountDetailView);
          const list = settingsForm.querySelector(".bento-accounts");
          if (list) populateAccounts(list);
          return loadFolders();
        })
        .catch(function (err) {
          console.warn("Bento: account delete failed", err);
          delYes.disabled = false;
          delNo.disabled = false;
          showSettingsStatus(status, "danger", "Couldn't delete the account.");
        });
    });
    delWrap.appendChild(delBtn);
    delWrap.appendChild(confirmBox);
    actSet.appendChild(delWrap);
    accountDetailForm.appendChild(actSet);

    accountDetailForm.appendChild(status);

    // --- Inert placeholders: fields with NO backend yet. Rendered disabled and clearly labelled
    //     so they don't read as working. Wire these once the server grows the fields. ---
    const soonSet = el("fieldset", "bento-fieldset bento-fieldset--inert");
    soonSet.appendChild(el("legend", null, "Not available yet"));
    soonSet.appendChild(
      el("p", "bento-field__hint", "These aren't wired to the server yet — shown so you know they're coming.")
    );
    // Reply-from identity (no backend field).
    const replyFrom = textField("acct-detail-reply-from", "Reply-from identity", "");
    replyFrom.input.disabled = true;
    replyFrom.input.placeholder = account.address;
    soonSet.appendChild(replyFrom.field);
    // Signature (no backend field).
    const sigField = el("div", "bento-field");
    const sigLabel = el("label", null, "Signature");
    sigLabel.setAttribute("for", "acct-detail-signature");
    sigField.appendChild(sigLabel);
    const sigCtl = el("span", "pf-v6-c-form-control");
    const sig = el("textarea");
    sig.id = "acct-detail-signature";
    sig.rows = 3;
    sig.disabled = true;
    sigCtl.appendChild(sig);
    sigField.appendChild(sigCtl);
    soonSet.appendChild(sigField);
    // Per-label / per-channel sync toggles (no backend field).
    const perLabel = switchField("acct-detail-per-label", "Per-label / per-channel sync toggles", false);
    perLabel.input.disabled = true;
    const perLabelField = el("div", "bento-field");
    perLabelField.appendChild(perLabel.wrap);
    soonSet.appendChild(perLabelField);
    // Per-account sync-status detail (no backend field).
    soonSet.appendChild(el("p", "bento-field__hint", "Per-account sync status — pending backend support."));
    accountDetailForm.appendChild(soonSet);
  }

  // Read-only Connectors dashboard: a line per account (dot, name, kind, on/off, lookback) and the
  // AI model connection (backend, project, base model, two role models). Reuses /api/accounts and
  // the settings already rendered.
  async function populateConnectors(container, settings) {
    const s = settings || {};
    let accounts;
    try {
      accounts = ((await getJSON("/api/accounts")) || {}).accounts || [];
    } catch (err) {
      container.textContent = "";
      container.appendChild(el("p", "bento-field__hint", "Couldn't load connectors."));
      return;
    }
    container.textContent = "";

    container.appendChild(el("h3", "bento-connectors__heading", "Accounts"));
    if (!accounts.length) {
      container.appendChild(el("p", "bento-field__hint", "No accounts connected yet."));
    } else {
      accounts.forEach(function (a) {
        const line = el("div", "bento-connectors__row");
        line.appendChild(accountObjDot(a));
        line.appendChild(el("span", "bento-connectors__name", a.display_name || a.address));
        line.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        line.appendChild(el("span", null, bentoAccountKindLabel(a.kind)));
        line.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        line.appendChild(el("span", null, a.enabled ? "on" : "off"));
        line.appendChild(el("span", "bento-account-row__dot-sep", "·"));
        line.appendChild(el("span", null, lookbackSummary(a.lookback_days).replace(/^Lookback: /, "")));
        container.appendChild(line);
      });
    }

    // AI models are per account now: one line each showing the fixed provider and the chosen
    // Summarizer/Drafter (or "default", or the no-key state for a personal account without a key).
    container.appendChild(el("h3", "bento-connectors__heading", "AI models"));
    accounts.forEach(function (a) {
      const provider = a.provider || accountProvider(a.address);
      const line = el("div", "bento-connectors__row");
      line.appendChild(el("span", "bento-connectors__key", a.display_name || a.address));
      let detail;
      if (provider === "openrouter" && a.openrouter_key_present !== true) {
        detail = providerLabel(provider) + " · no key";
      } else {
        detail = providerLabel(provider)
          + " · " + (a.summarizer_model || "default")
          + " / " + (a.drafter_model || "default");
      }
      line.appendChild(el("span", null, detail));
      container.appendChild(line);
    });

    // Resync all: queue a full sweep across every account.
    const actions = el("div", "bento-connectors__actions");
    const resyncAll = el("button", "pf-v6-c-button pf-m-secondary");
    resyncAll.type = "button";
    resyncAll.appendChild(el("span", "pf-v6-c-button__text", "Resync all"));
    const connStatus = el("span", "bento-field__hint");
    resyncAll.addEventListener("click", function () {
      resyncAll.disabled = true;
      connStatus.textContent = "";
      postJSON("/api/sweep", { full: true })
        .then(function () { connStatus.textContent = "Sweep queued."; })
        .catch(function (err) { console.warn("Bento: resync request failed", err); connStatus.textContent = "Couldn't request a resync."; })
        .finally(function () { resyncAll.disabled = false; });
    });
    actions.appendChild(resyncAll);
    actions.appendChild(connStatus);
    container.appendChild(actions);
  }

  // Fill the Settings "Browser extension" block from /api/extension-info: the served vs
  // installed version (so a stale extension stands out), whether it's connected, and when
  // it last checked in.
  async function populateExtensionInfo(container) {
    let info;
    try {
      const resp = await fetch("/api/extension-info", { headers: { Accept: "application/json" } });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      info = await resp.json();
    } catch (err) {
      container.textContent = "";
      container.appendChild(
        el("p", "bento-field__hint", "Couldn't check the extension status.")
      );
      console.warn("Bento: extension-info unavailable", err);
      return;
    }
    container.textContent = "";
    const served = info.served_version || "";
    const installed = info.installed_version || "";
    if (!installed) {
      container.appendChild(
        el("p", "bento-field__hint", "No extension has checked in yet. Install or reload it.")
      );
    } else if (served && installed !== served) {
      container.appendChild(
        buildAlert(
          "warning",
          "status",
          "Installed " + installed + ", but " + served + " is available — reload the extension."
        )
      );
    } else {
      container.appendChild(el("p", "bento-field__hint", "Installed version " + installed + " (up to date)."));
    }
    const checkin = info.last_checkin ? formatDetailDate(info.last_checkin, info.last_checkin) : "never";
    container.appendChild(
      el(
        "p",
        "bento-field__hint",
        (info.connected ? "Connected · last check-in " : "Not connected · last check-in ") + checkin
      )
    );
    // Stale-copy visibility: every build still checking in (the server ages a version out once it
    // stops, within a couple of minutes). More than one means old copies are still loaded in
    // chrome://extensions and should be removed; a copy that has stopped drops off on its own.
    const seen = info.versions_seen || {};
    const versions = Object.keys(seen).sort();
    if (versions.length > 1) {
      container.appendChild(
        buildAlert(
          "warning",
          "status",
          versions.length + " extension copies active now: " + versions.join(", ") +
            " — remove the old ones in chrome://extensions."
        )
      );
    } else if (versions.length === 1) {
      container.appendChild(
        el("p", "bento-field__hint", "One extension copy active (" + versions[0] + ").")
      );
    }
  }

  async function saveSettings(body, status, saveBtn) {
    saveBtn.disabled = true;
    try {
      const resp = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      showSettingsStatus(status, "success", "Settings saved.");
      // Folder counts / sources may have changed; refresh the spine quietly.
      loadFolders();
    } catch (err) {
      showSettingsStatus(status, "danger", "Couldn't save settings.");
    } finally {
      saveBtn.disabled = false;
    }
  }

// Test-only surface (node), same guard as app-texts.js.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { accountSourceView, accountUrlPayload, accountUrlError, renderMirrorToggle };
}

