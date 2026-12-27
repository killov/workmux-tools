# Niimbot — WorkMux plugin

Labels for [NIIMBOT](https://www.niimbot.com) printers: a bot designs a label (text, QR code, barcode, picture, frame),
shows a preview and prints it; a person does the same in the plugin's window, in the browser, over the same label.
Bots see the tools as `niimbot__<tool>`. The plugin is made for the **NIIMBOT B21 Pro**; other models work as far as
[niimbluelib](https://github.com/MultiMote/niimbluelib) knows them.

The printer is connected to the computer or phone of a person, over Bluetooth or USB. The container cannot reach it, so the
page in the person's browser prints ([Web Bluetooth](https://developer.mozilla.org/docs/Web/API/Web_Bluetooth_API),
[Web Serial](https://developer.mozilla.org/docs/Web/API/Web_Serial_API)), also what the bot asks for.

> **Not tried on a real printer yet.** Printing is tested against a simulated B21 Pro (`test/fake-printer.js`) through the
> real client of niimbluelib. [Trying it on a B21 Pro](#trying-it-on-a-b21-pro) says how to check the rest.

## Tools

| Tool | What it does |
| --- | --- |
| `label_create` | new label: size in mm, model, items; empty or from a `template` |
| `label_update` | change the size and properties, `add`, `change` and `remove` items |
| `label_get`, `label_list` | content of a label; the labels and templates in `/work` |
| `label_preview` | the PNG that would be printed, one pixel per dot, as `<name>.preview.png` |
| `template_save` | keep a label as `/work/templates/<name>.niimlabel.json` |
| `label_open` | show a label in the window |
| `printer_status` | is the window open, which printer is connected, print head, battery, lid, paper, age of the data |
| `print` | print `copies` (1 to 100) with `density` and `label_type`; waits up to 20 s |
| `print_status` | state of a print job |

Example: "a 50 × 30 mm label with the name, a QR code and our logo, two pieces"

1. `plugin_upload_file` → `/work/logo.png`
2. `niimbot__label_create {"path":"shelf","width_mm":50,"height_mm":30,"items":[{"type":"text","text":"Příliš žluťoučký kůň","x":2,"y":2,"width":28,"height":12},{"type":"qr","text":"https://example.com/a1","x":32,"y":2,"width":16,"height":16},{"type":"image","path":"/work/logo.png","x":2,"y":16,"width":12,"height":12}]}`
3. `niimbot__label_preview {"path":"shelf"}` → `/work/shelf.preview.png`, 591 × 354 px, then `plugin_download_file`
4. the person opens the window and connects the printer
5. `niimbot__print {"path":"shelf","copies":2}` → `"state": "done"`

## Printing step by step

1. Turn the printer on, put the roll in and close the lid. Close the NIIMBOT app on your phone: the printer talks to one
   device at a time.
2. Open the Niimbot window in WorkMux in a browser from the table below.
3. Press **Connect Bluetooth**, pick the printer in the list of the browser (its name starts like the model) and wait until
   its model shows. With a cable press **Connect USB** and pick the serial port.
4. Check that the size of the label is the size on the roll. A label made for another model is refused; the window offers
   to switch it.
5. Press **Print**, or ask the bot. Keep the window open and in front until it is done: browsers slow down pages in the
   background, and WorkMux closes a window nobody has looked at for a few minutes.

### Browsers

The window asks the browser what it can do, not for its name, and says what to do when a way is missing.

| Browser | Bluetooth | USB |
| --- | --- | --- |
| Chrome, Edge on Windows and macOS | yes | yes, when WorkMux allows it, see below |
| Chrome on Linux | behind `chrome://flags/#enable-web-bluetooth` | as above |
| Chrome on Android | yes | only versions with Web Serial |
| Safari, every browser on iPhone and iPad | no | no |
| Firefox | no | only versions with Web Serial |

Without either, designing, saving, the preview and **Download PNG** still work.

**USB in WorkMux.** On 2026-12-27 `app.workmux.com` sent `Permissions-Policy: … serial=()`, which turns Web Serial off in the
page and in every frame of it; an `allow` attribute on the frame cannot bring it back (measured in Chromium 141). While the page with the
window sends it, USB does not work there and the window says so. It needs a change in WorkMux. `bluetooth` is not in the header, so a frame
of the same origin may use it.

**The WorkMux desktop app** (Electron) has to show the list of devices itself (`select-bluetooth-device`,
`select-serial-port`). Whether it does was not tested; when no list appears, use Chrome or Edge.

**More people in the window.** **Print** in the window prints on the printer connected in that very page. The bot prints on the
one that was connected last.

## When a print breaks off

A label may have come out although the connection was lost, so nothing is ever sent twice on its own:

- The page prints a job only after the plugin granted it, and every job is granted once.
- `failed` means that nothing was printed. A page that does not take a job in 5 s never prints it.
- Whatever goes wrong after the grant (Bluetooth lost, window closed, printer error, 30 s without progress) ends as `unknown`
  with the reason. When the page comes back and knows how it ended, the job becomes `done`.
- After `unknown` the same label prints only with `reprint: true`, or with **Print again** in the window. Look at the printer
  first.

## Models

Resolution, direction, darkness and paper of each model come from the
[table of niimbluelib](https://github.com/MultiMote/niimbluelib/blob/main/src/printer_models.ts) (0.50.1). There is no complete list of
models that work; those people have tried are in [niimbluelib#1](https://github.com/MultiMote/niimbluelib/issues/1). A printer the library
has no print protocol for is refused.

For the B21 Pro (`B21_PRO`, id 785) the library gives 300 dpi, darkness 1 to 5 (default 3), rolls with gaps, black mark, continuous
and transparent, and the print task `D110M_V4`. The issue above names it as tried by the author
of the library and another user. The width of the print head is read from the
printer; until then the window counts with 591 dots (50 mm), from niimbluelib 0.49.1.

## Limits

- Labels 5 to 120 mm wide and 5 to 300 mm high, and never wider than the print head: nothing is scaled down on its own.
- Black only: no two-colour or grey printing, no heat shrink tubes, no printing from a table, no firmware updates.
- One font, DejaVu Sans, regular and bold. It has Latin, Greek and Cyrillic letters, no Chinese, Japanese or emoji; look at the
  preview.
- QR modules are at least 0.25 mm and bars 0.16 mm, always whole dots. A code that does not fit is an error, not a smaller code.
- Pictures up to 20 MB and 40 million pixels.
- `/work` is deleted with the conversation. Download labels and templates (`.niimlabel.json`) you want to keep.

## How it works

- `labels.mjs`: the only writer of label files. The tools and the window change items by id through it. A change of an item that
  somebody else changed meanwhile is refused with its current state; changes of different items meet.
- `render.mjs`: draws a label in dots, the same module on the server and in the page. What is printed is always the PNG of the server, the one
  `label_preview` gives.
- `jobs.mjs`: the states of a print. `window.mjs`: the page and its WebSocket `/page` on port 8081. Every request needs the token of
  WorkMux; from the role `view` only reading is taken.
- `web/`: the editor (`editor.js`, `document.js`) and the printer (`printer.js`).
- `contract.mjs` is an unchanged copy of [`craft-common/gui/contract.mjs`](../craft-common/gui/contract.mjs), a test compares them.
- `CLAIM_SECONDS` (5), `STALL_SECONDS` (30) and `PRINT_WAIT_SECONDS` (20) change the times above.

```bash
npm ci
npm test                             # browser tests need Chromium: CHROME=<path> or npx playwright install chromium
SCREENSHOTS=<folder> npm test        # with pictures of the window
node test/proxy.mjs http://<container>:8081 <token>   # the window by hand, as behind the proxy of WorkMux
```

## Trying it on a B21 Pro

Not verified on hardware: printing itself, darkness, offset and margins, how the B21 Pro behaves when the connection breaks, the
window inside WorkMux and its desktop app.

1. Turn the printer on, put labels in, close the NIIMBOT app on the phone.
2. Open the window in Chrome, **Connect Bluetooth**, pick the printer. Expected: `B21_PRO over Bluetooth, print head 591 dots`. Note the
   number when it is another one, or the text of the error.
3. **New**, with the size of your labels (50 × 30 mm if they are). Add a frame, a text and a QR code, print one copy. Measure the frame: its width and
   height against the values in the editor, and how far it is from each edge. Read the QR code with a phone. When it is too light or too dark,
   change Darkness.
4. Ask the bot to print the same label twice. Two labels come out and it answers that they are printed.
5. Print five copies and turn the printer off after the first. The window and the bot say that the result is not certain. Turn it on and connect
   again: nothing comes out by itself, and **Print** asks before it prints again.
6. USB only after WorkMux stops sending `serial=()`; then the same with **Connect USB**.

## Licenses

The plugin is [MIT](../LICENSE). It uses:

- [niimbluelib](https://github.com/MultiMote/niimbluelib) by MultiMote, MIT: the printer protocol. The course of a print follows
  [niimblue](https://github.com/MultiMote/niimblue), also by MultiMote and MIT, a complete label application worth a look.
- [bwip-js](https://github.com/metafloor/bwip-js) by Mark Warren, MIT, with BWIPP by Terry Burton, MIT: QR codes and barcodes.
- [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas), MIT, with [Skia](https://skia.org), BSD: drawing on the server.
- [DejaVu fonts](https://dejavu-fonts.github.io), under their
  [own license](https://dejavu-fonts.github.io/License.html) (Bitstream Vera and Arev, changes in the public domain).

Not affiliated with NIIMBOT.
