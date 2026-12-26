# Bambu Lab — WorkMux plugin

Slice 3D models for Bambu Lab printers and print them on a printer in the local network. Slicing runs the
[OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer) CLI (pinned release, its bundled Bambu Lab system profiles);
the printer is controlled in LAN mode — FTPS for the file, MQTT for commands and status — without Bambu Cloud.
Bots see the tools as `bambulab__<tool>`.

## Tools

| Tool | What it does |
| --- | --- |
| `slice` | `{path, output?, printer_model?, nozzle?, filament?, layer_height?, infill?, supports?, brim?, bed_type?, copies?, auto_orient?}` → `.gcode.3mf` in `/work`, a PNG preview per plate, `estimated_time_s` / `estimated_time`, `filament_g`, `filament_m` and the profiles used. Works without a printer. |
| `printer_status` | State (`IDLE`, `RUNNING`, `PAUSE`, `FINISH`, `FAILED`…), nozzle/bed/chamber temperatures, AMS trays (type, color, remaining %, `ams_mapping_index`), external spool, the running job and %, Wi-Fi signal, firmware, errors. |
| `print` | `{path, confirm, plate?, use_ams?, ams_mapping?, bed_leveling?, timelapse?, flow_cali?}`: uploads the `.gcode.3mf` and starts the plate. Without `confirm: true` it does nothing and tells the bot to ask the user. Refuses when the printer is busy. |
| `print_control` | `{action: pause \| resume \| stop, confirm?}`; `stop` needs `confirm: true`. Returns the new state. |
| `print_status` | State, %, remaining minutes, layer, the print error and HMS messages translated to text with a link to the Bambu Lab wiki. |

### slice

- `path`: STL, 3MF, STEP/STP or OBJ in `/work` (e.g. an STL exported by SolidCraft). The output defaults to
  `<name>.gcode.3mf` next to it; previews are `<name>.plate_<n>.png`.
- `printer_model`: X1C (X1 Carbon), X1, X1E, P1S, P1P, P2S, A1, A1 mini (A1M), A2L, H2D, H2D Pro (H2DP), H2S, H2C,
  X2D — whatever the pinned OrcaSlicer has profiles for; an unknown model lists them. Default: the
  `BAMBU_PRINTER_MODEL` of the plugin's access, else X1C.
- `nozzle`: 0.2, 0.4 (default), 0.6, 0.8.
- `filament`: system filament profile without the printer suffix, e.g. `Bambu PLA Basic` (default), `Bambu PETG HF`,
  `Generic PLA`; an unknown name lists those available for the printer and nozzle.
- `layer_height`: picks the system process profile with the nearest layer height and sets the exact value.
- `infill` (%), `supports` (`none` default, `normal`, `tree`), `brim` (`auto` default, `none`, `outer`),
  `bed_type` (`textured_pei` default, `cool`, `engineering`, `high_temp`, `supertack` — sets the bed temperature),
  `copies` (1–50, arranged on the plate; more plates when they do not fit), `auto_orient` (default true).

The model is arranged on the plate and sliced for all plates. A broken model, one that does not fit the printer or
an unknown model/filament comes back as an error with OrcaSlicer's reason.

## Set up the printer

Firmware released from 2025 accepts commands from third-party tools only in **LAN Only mode with Developer Mode on**.
Status reports may still arrive without Developer Mode, but `print` and `print_control` are rejected.

1. On the printer's screen open the network settings (X1/P1/H2 series: Settings → Network / WLAN; A1 series:
   Settings → LAN Only), turn on **LAN Only mode** and then **Developer Mode**.
2. Note the **IP address** (network settings), the **serial number** (Settings → Device) and the **access code**
   (shown next to LAN Only mode; it changes whenever LAN Only is switched off and on).
3. In WorkMux fill in the plugin's one **Bambu Lab** access (Project settings → Plugins → Bambu Lab):

| Field | Secret | Required | What |
| --- | --- | --- | --- |
| `BAMBU_PRINTER_IP` | no | no | IP address of the printer in the local network |
| `BAMBU_SERIAL` | no | no | Serial number of the printer |
| `BAMBU_ACCESS_CODE` | yes | no | LAN access code |
| `BAMBU_PRINTER_MODEL` | no | no | Default model for `slice`, e.g. `P1S`, `A1 mini` |

All are optional so the plugin starts and `slice` works without a printer; the printer tools then return which
field is missing and these steps. The access code is never logged or returned.

### Network

The plugin talks to the printer directly (TCP 990 for FTPS, 8883 for MQTT), so its container **must run on a Docker
host in the same local network as the printer**: in WorkMux pin the plugin to that host (the docker host of the
project's plugin settings). Give the printer a DHCP reservation so its IP does not change. Before connecting, the
plugin checks the port with a 5 s timeout; an unreachable printer comes back as an error with the IP, the port and
what to check, not as a hanging call. A refused access code and a rejected command (Developer Mode off) have their
own messages.

## Printing workflow for bots

1. `slice` → show the preview, time and grams; download the `.gcode.3mf` with `plugin_download_file` if wanted.
2. `printer_status` → the printer is idle and an AMS tray holds the wanted material (`ams_mapping_index`).
3. Ask the user — printing uses filament, moves the machine and needs an empty plate — then
   `print {path, confirm: true, ams_mapping: [<index>]}`.
4. `print_status` for progress; `print_control` only when the user asks.

## Limits

- Only LAN mode; Bambu Cloud and its API are not used.
- One plate per `print` call (`plate`, default 1); multi-plate files are printed plate by plate.
- The file is uploaded to the printer's storage root and started from `file:///sdcard/<file>`; the storage card must
  be inserted and have space.
- Not covered: camera and timelapse download, listing or deleting files on the printer, calibration, editing AMS
  slots, custom or imported slicer profiles.
- Printing on a real printer has not been verified yet. The LAN protocol (FTPS + MQTT) is tested against a mock
  printer (`test/mock-printer.mjs`) only.
- The Dockerfile pins OrcaSlicer's AppImages for amd64 and arm64. The image is large (OrcaSlicer needs GTK, WebKit
  and Mesa even headless) and slicing wants the 2 GB of memory the manifest asks for.

## Development

```bash
npm ci
npm test   # printer tools against a mock printer (MQTT over TLS + implicit FTPS); needs openssl
```

`slice` needs OrcaSlicer and is tested in the Docker image. `BAMBU_MQTT_PORT` and `BAMBU_FTPS_PORT` override the
printer ports (the tests use them); `SLICE_TIMEOUT_SECONDS` (default 600) limits one slicing run.
