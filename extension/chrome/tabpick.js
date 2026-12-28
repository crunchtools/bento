// tabpick.js — which open Gmail tab the worker uses for each account. Loaded by background.js with
// importScripts, and required by node:test; pure, no chrome.* calls.
//
// Offer each tab's BENTO_WHOAMI reply in the order it arrives. The first tab per account wins,
// except that a tab holding a live Gmail session replaces one that doesn't: a stale tab answering
// first must not strand the account's actions while a working tab sits beside it.
function bentoTabPicker() {
  const byAccount = new Map();
  const withSession = new Set();
  return {
    byAccount: byAccount,
    offer: function (resp, tabId) {
      if (!resp || !resp.account) return false;
      const account = resp.account;
      if (byAccount.has(account) && (!resp.session || withSession.has(account))) return false;
      byAccount.set(account, tabId);
      if (resp.session) withSession.add(account);
      return true;
    }
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { tabPicker: bentoTabPicker };
}
