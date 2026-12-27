# Niimbot — WorkMux plugin

Design labels and print them on NIIMBOT label printers. The bot puts a label together (text, QR code, barcode, image),
shows a PNG preview and prints; a person edits the same label in a window in their browser. Made for the **B21 Pro**.
Bots see the tools as `niimbot__<tool>`.

The plugin runs in a container, the printer is next to the person. The container therefore never talks to it: the
window connects the printer from the person's browser (Web Bluetooth or Web Serial) with
[niimbluelib](https://github.com/MultiMote/niimbluelib), and a print of the bot goes through that window.

## Tools

| Tool | What it does |
| --- | --- |
| `label_create` | `{path, width, height, elements, dpi?, density?, paper?, overwrite?}` → a label file in `/work` |
| `label_update` | `{path, change?, add?, remove?, width?, height?, …}`: changes elements by `id`, the rest stays |
| `label_get`, `label_list` | a label as it is saved now, with the person's changes; all labels and templates |
| `label_preview` | `{path, output?}` → PNG in `/work`, the pixels that are printed |
| `template_save`, `template_use` | a label as a template; a new label from it with other values |
| `printer_status` | is the window open and a printer connected, its model, battery, cover, roll; otherwise what to do |
| `print` | `{path, confirm, copies?, density?, paper?, reprint?}`; does nothing without `confirm: true` |
| `print_status` | how a print ended, also one started by a person |

### The label

`/work/<name>.niimbot.json`, templates in `/work/templates/`. Sizes are millimetres from the top left corner; every
element has a box `x`, `y`, `w`, `h` and a `rotation` of 0, 90, 180 or 270.

| `type` | Values |
| --- | --- |
| `text` | `text`, `size` in points (without it as large as the box allows), `font` (`sans`, `condensed`, `serif`, `mono`), `bold`, `align`, `valign` |
| `qr` | `data`, `ecc` (`L`, `M`, `Q`, `H`); the white border of 4 squares is inside the box |
| `barcode` | `data`, `format` (`code128`, `code39`, `ean13`, `ean8`, `upc`, `itf14`), `show_text` |
| `image` | `path` of a PNG, JPEG or WebP in `/work`, `mode` (`threshold`, `dither`), `threshold`, `stretch` |
| `line`, `rect` | a line fills its box; `rect` has `stroke` and `fill` |

The server alone draws labels, so the preview, the window and the print have the same pixels: black and white, codes on
whole dots. A code that does not fit into its box is an error, not a blurred picture.

## Connect the printer

1. Turn the printer on and quit the NIIMBOT app on your phone; the printer takes one connection at a time.
2. Open the **Niimbot** window of the conversation in WorkMux, in a browser from the table below.
3. Press **Connect Bluetooth** and pick the printer (its name begins with `B21`). **Other NIIMBOT model…** lists all of
   them. With a cable: **Connect USB** and pick the serial port of the printer. Do not pair it in the system first.
4. Check the line under *Printer*: a B21 Pro says `B21_PRO`, 300 dpi, prints 48.77 mm wide. When the printer knows its
   roll, **Use the size of the roll** sets the size of the label.
5. Print from the window, or ask the bot. Keep the window open: WorkMux closes one nobody watches after 3 minutes, and
   reloading or closing the page ends the connection to the printer.

| Browser | Bluetooth | USB |
| --- | --- | --- |
| Chrome, Edge on Windows and macOS | yes | yes |
| Chrome, Edge on Linux | only with the flag `enable-experimental-web-platform-features` | yes |
| Chrome on Android | yes | no |
| Safari, all browsers on iPhone and iPad | no | no |
| Firefox | no | depends on the version |

Elsewhere the window says why it cannot connect; designing, saving and **Download PNG** work everywhere. WorkMux has to
be open over https. The **WorkMux desktop app** needs its own list of devices for this, see [Limits](#limits); use a
browser until it has one.

## Printers

Defaults are those of the B21 Pro: 300 dpi, a print head of 576 dots (48.8 mm), density 3 of 1–5, labels with gaps, print
job `D110M_V4` of niimbluelib. A label wider than the head is printed centred and what sticks out is cut, with a warning:
on a 50 mm label about 0.7 mm at each side.

Other models take their values from niimbluelib and from what the printer reports; when it does not know
how a model prints (B31, B3S, S6…), nothing is guessed: the person picks the **Print protocol** under *Printer* and can
change it when labels come out wrong. There is **no complete list of supported models**: the tested ones are in
[MultiMote/niimbluelib#1](https://github.com/MultiMote/niimbluelib/issues/1), where the B21 Pro is listed as fully
supported with firmware 3.06 and as tested by others with 2.21.

## What a print can end with

A print is sent to the printer at most once and is never repeated by itself.

- `done`: the printer confirmed all copies.
- `cancelled`, or `failed` with *Nothing was printed*: the reason is in the message (window closed, cover open…).
- `unknown`, or `failed` after some copies: the connection broke, or the printer reported an error on the way. The label
  may have come out. Look at the printer; the same label prints again only with `reprint: true`, or after a question in
  the window.
- `printing`: longer than `print` waits (25 s); ask `print_status`.

## The window

HTTP and the WebSocket `/ws` on port 8081, by [the contract](../README.md#the-window). Everything needs the platform's
token; the role `view` may look, every change and print is refused with 403. Changes of the bot appear in the window at
once and a save over a newer version is refused, so nobody overwrites the other. After a change by the person, the next
tool result carries `workmux/human-changed`.

## Limits

- **Not verified on a real printer.** Pairing, printing over Bluetooth and USB, the position and the density on a
  B21 Pro were tested only against a simulated one that speaks its protocol.
- The WorkMux desktop app (Electron) has to handle the choice of a device in its main process
  (`select-bluetooth-device`, `select-serial-port`); without it Electron cancels the request and the window says so.
- USB on Windows may not work while the port uses NIIMBOT's own driver.
- Labels up to 100 × 300 mm and 100 elements, images up to 20 MB and 40 million pixels, 100 copies in a print.
- One colour only. No gray or red printing, no RFID, no firmware updates, no import of niimblue files, no bulk print
  from CSV. The orientation in the EXIF data of a photo is ignored.
- The serial number of the printer stays in the browser; neither it nor what is on labels is logged.
- `/work` is deleted with the conversation: download labels and templates you want to keep.

## Try it on a B21 Pro

1. Turn the printer on with a roll in it, quit the NIIMBOT mobile app, open the window in Chrome or Edge.
2. **Connect Bluetooth**. Expect `B21_PRO`, 300 dpi, 48.77 mm and the size of the roll.
3. **New**, **Use the size of the roll**, add a **Frame** 1 mm from the edges and a **QR code**, print 1 copy.
4. Measure the frame (size and shift) and scan the code with a phone. When it is pale, raise the density.
5. Let the bot print the same label. **Disconnect**, connect the cable, **Connect USB**, print again.
6. Print 3 copies and turn the printer off after the first one. Expect "may have been printed". Turn it on, connect: nothing
   may come out on its own.

## Development

```bash
npm ci
npm test                      # the page tests need Chromium (CHROME, or the one of Playwright)
SCREENSHOTS=/tmp npm test     # keeps pictures of the window
```

`NIIMBOT_SIMULATOR=1` adds **Connect simulated printer** to the window: a B21 Pro in JavaScript (`web/simulator.js`) that
counts the copies and can open its cover or drop the connection. Without the variable the server does not hand it out.

```bash
docker build -t niimbot . && docker run --rm -p 8080:8080 -p 8081:8081 -e WORKMUX_UI_TOKEN=test -e NIIMBOT_SIMULATOR=1 niimbot
curl -X POST -H 'x-workmux-ui-token: test' http://localhost:8080/workmux/ui/open
```

The page at port 8081 then needs `x-workmux-ui-token: test` and `x-workmux-ui-role: control` with every request.

## Licenses

The plugin is MIT. It uses [niimbluelib](https://github.com/MultiMote/niimbluelib) (MIT, MultiMote; the simulator's answers
come from the printer dumps in its tests), [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) (MIT),
[JsBarcode](https://github.com/lindell/JsBarcode) (MIT, Johan Lindell),
[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT, Kazuhiko Arase),
[image-size](https://github.com/image-size/image-size) (MIT, netroy), [ws](https://github.com/websockets/ws) (MIT, Einar Otto
Stangvik) and the [DejaVu fonts](https://dejavu-fonts.github.io) (Bitstream Vera license, changes in the public domain).
[niimblue](https://github.com/MultiMote/niimblue), by the author of niimbluelib, is a full label editor without a bot; no
code of it is used here.
