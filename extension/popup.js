"use strict";
const $ = (s) => document.querySelector(s);
const make = (tag, text) => { const el = document.createElement(tag); if (text) el.textContent = text; return el; };

async function render() {
  // ?tab= is used by the automated tests, which open this page in a normal tab.
  const asked = Number(new URLSearchParams(location.search).get("tab"));
  const tabId = asked || (await browser.tabs.query({ active: true, currentWindow: true }))[0].id;
  const act = async (msg) => { await browser.runtime.sendMessage({ ...msg, tabId }); render(); };
  const s = await browser.runtime.sendMessage({ kind: "get", tabId });

  document.body.className = s.level;
  $("#site").textContent = s.topHost;
  const text = {
    danger: ["Don't enter your card on this page", "If you already did, freeze that card in your banking app."],
    caution: ["Take care on this page", "Nothing here proves a skimmer, but there is something to check."],
    info: ["No warning signs found", ""],
    none: s.cardForm
      ? ["No warning signs found", `The card form comes from ${s.processors.join(", ")}.`]
      : ["No card form on this page", "Skim Guard will check again if one appears."]
  }[s.topHost ? s.level : "none"];
  if (!s.topHost) text.splice(0, 2, "Nothing to check here", "Reload the page if it was open before Skim Guard was installed.");
  $("#headline").textContent = text[0];
  $("#summary").textContent = text[1];

  $("#findings").replaceChildren(...s.findings.map((f) => {
    const item = make("article");
    item.append(make("h2", f.title), make("p", f.body));
    if (f.id === "card-leak") {
      const b = make("button", `${f.detail} is this shop's payment company: allow it`);
      b.addEventListener("click", () => act({ kind: "allow", host: f.detail }));
      item.append(b);
    }
    return item;
  }));

  $("#allowed").hidden = !s.allowed.length;
  $("#allowed ul").replaceChildren(...s.allowed.map((host) => {
    const li = make("li", host);
    const b = make("button", "Remove");
    b.addEventListener("click", () => act({ kind: "disallow", host }));
    li.append(b);
    return li;
  }));

  $("#theme").hidden = !s.otherTheme;
  $("#contacts").hidden = !s.contacts.length;
  $("#contacts summary").textContent = `Other sites contacted since you typed your card (${s.contacts.length})`;
  $("#contacts ul").replaceChildren(...s.contacts.map((h) => make("li", h)));
}
render();
