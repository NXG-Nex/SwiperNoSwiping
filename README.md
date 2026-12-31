# Skim Guard

A Firefox and Chrome extension that warns about fake card forms at checkout and stops your card number being sent to unknown websites. Everything runs on your device. It has no server, no tracking, and never saves your card number.

## Try it in Firefox

1. In Firefox, open `about:debugging#/runtime/this-firefox`
2. Choose **Load Temporary Add-on** and pick `extension/manifest.json`
3. Reload any shop pages that were already open

Firefox removes temporary add-ons when it closes.

## Install it permanently and share it

Firefox only keeps add-ons that Mozilla has signed. Signing is free.

1. Run `python build.py` to create the zip in `dist/`
2. Sign in at https://addons.mozilla.org/developers/ and choose **Submit a New Add-on**
3. Choose how to distribute it:
   - **On your own**: you get a signed `.xpi` file to send to friends, who open it in Firefox
   - **On this site**: a public page with automatic updates, which also works in Firefox for Android
4. Upload the zip

Before the first upload, you can change the `id` in `extension/manifest.json`. After that it must stay the same. Raise `version` for every new upload.

## Use it in Chrome or Edge

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**
2. Choose **Load unpacked** and pick the `chrome` folder
3. Reload any shop pages that were already open

It stays installed after a restart, as long as the folder stays where it is.

The Chrome version finds the same warning signs, but its blocking is weaker. Chrome doesn't let extensions inspect a request and stop it, so Skim Guard checks from inside the page instead:

| | Firefox | Chrome and Edge |
|---|---|---|
| Finding fake forms and hidden code | Yes | Yes |
| Stopping you typing on a red page | Yes | Yes |
| Blocking your card number being sent away | In the browser, where the page can't interfere | Inside the page. A skimmer built to get around it could succeed |
| If the number is sent another way | Still checked | Sends an alert that it may have been stolen, and blocks other sites on that page from then on |
| Address bar colours | Yes | No, the button's badge changes colour instead |

Use Firefox for shopping if you can choose.

## What it does

| Level | What happens | Examples |
|---|---|---|
| Red | Warning, and typing into the page's card fields is stopped | A second card form next to the real one; a form imitating Stripe; a card form under cash on delivery; hidden code in a 1px image or fake font; a Shopee or Lazada lookalike asking for a password or card |
| Orange | Small note, nothing is stopped | The shop collects the card on its own page; the card frame belongs to an unknown company |
| Green | A note that the card form was checked, and a tick on the button | No warning signs found |

The address bar turns green, orange or red to match, for the tab you are looking at. This works with Firefox's built-in **System**, **Dark** and **Light** themes. Firefox can't restore a custom theme afterwards, so with one of those the address bar is left alone and only the button's badge changes colour.

It also blocks these:
- Any request carrying your typed card number to a site that isn't the shop or a known payment company. This covers plain, spaced, split, reversed, base64, hex and URL-encoded numbers.
- WebRTC data connections on checkout pages, and blockchain lookups that some skimmers use to find their server.

If a real payment company gets blocked, open the Skim Guard button and allow it for that shop.

## What it can't do

- Spot a card number that was **encrypted** before being sent. Some skimmers do this. Skim Guard may still catch the fake form or the loader.
- Spot theft through the **shop's own server**, or a breach at the shop.
- Protect **mobile apps**, such as the Shopee and Lazada apps, or other browsers.
- Prove that a page is safe. "No warning signs found" means only that.

Card limits, instant bank alerts, and wallets or virtual cards still matter.

## Editing the lists

Payment companies, protected brands and large sites are at the top of `extension/rules.js`.

## Changing the code

`extension/` is the original. `python build.py` copies the shared files into `chrome/` and packs both versions into `dist/`.

## Tests

```powershell
node --test test/unit.test.js
python test/run_firefox.py
python test/run_firefox.py --live
node test/run_chrome.mjs
```

The Firefox tests use a temporary profile and pages on your own machine that copy real skimmer techniques. `--live` opens real public pages and prints anything flagged.
