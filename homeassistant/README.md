# Home Assistant — WorkMux plugin

Wake a computer with Wake on LAN through [Home Assistant](https://www.home-assistant.io) and check that it came up.
A thin MCP server over the [Home Assistant REST API](https://developers.home-assistant.io/docs/api/rest/); the magic
packet is sent by Home Assistant, not by the plugin's container. Bots see the tools as `homeassistant__<tool>`.

## Tools

| Tool | What it does |
| --- | --- |
| `ha_status` | Checks the connection and the token: `{connected, version, wake_on_lan_service}`, plus `next_step` when the Wake on LAN integration is not loaded. |
| `wol_targets` | The `button.*` / `switch.*` entities of the Wake on LAN integration (`entity_id`, `name`, `state`, `assumed_state`), `default_entity` and `default_mac` from the plugin's access, `wake_on_lan_service`, `warnings`. |
| `wake_machine` | `{entity?, mac?, broadcast_address?}`: presses the button, turns on the switch, or calls `wake_on_lan.send_magic_packet` with the MAC address. Returns `{sent, called: {method, path, data}, source, note}`. |
| `ha_entity_state` | `{entity_id}` → `state`, `last_changed`, `last_updated` and the attributes `friendly_name`, `device_class`, `assumed_state`. Other attributes are left out: they can hold camera tokens or a person's position. |

### wake_machine

- Without `entity` and `mac` it uses `HA_WOL_ENTITY`, else `HA_WOL_MAC`. `entity` and `mac` together are an error.
- `mac` takes `00:11:22:33:44:55`, `00-11-22-33-44-55`, `0011.2233.4455` or `001122334455`.
- `broadcast_address` (IPv4) goes only with a MAC address; alone it uses `HA_WOL_MAC`. An entity has its own broadcast
  address in Home Assistant.
- `entity` must belong to the Wake on LAN integration or be exactly `HA_WOL_ENTITY`; any other button or switch is
  refused. There is no tool that calls an arbitrary Home Assistant service (locks, garage doors…) or turns a computer
  off.
- `sent: true` means Home Assistant accepted the call. A magic packet has no answer, so check the computer afterwards.

## Set up Home Assistant

1. **Wake on LAN integration.** Settings → Devices & services → Add integration → **Wake on LAN**, enter the MAC
   address of the computer (and a broadcast address when it is in another subnet). This creates a `button.*` entity
   and the action `wake_on_lan.send_magic_packet`. The same with `configuration.yaml` (restart Home Assistant after
   the change):

   ```yaml
   wake_on_lan:            # only the send_magic_packet action, for waking by MAC address

   switch:                 # optional: a switch.* entity
     - platform: wake_on_lan
       name: My PC
       mac: "00:11:22:33:44:55"
       host: 192.168.1.20  # pinged for the on/off state; without it the state is only assumed
   ```

2. **Ping integration** (recommended). Add integration → **Ping (ICMP)** with the IP address of the computer. Its
   `binary_sensor.*` is `on` when the computer answers, so the bot can verify the start with `ha_entity_state`. The
   computer's firewall must allow ping.
3. **Long-lived access token.** Click your profile (bottom left) → **Security** → **Long-lived access tokens** →
   Create token. Home Assistant shows it once.
   - The token of an **administrator** works for everything.
   - With the token of a **plain user** Home Assistant refuses to tell which entities belong to Wake on LAN:
     `wol_targets` lists only the defaults and `wake_machine` takes only a MAC address or `HA_WOL_ENTITY`. Home
     Assistant counts each such refusal as a failed login, which matters when `ip_ban_enabled` is on.
4. In WorkMux fill in the plugin's one **Home Assistant** access (Project settings → Plugins → Home Assistant):

| Field | Secret | Required | What |
| --- | --- | --- | --- |
| `HA_URL` | no | yes | Address of Home Assistant, e.g. `http://192.168.1.10:8123` or `https://xxx.ui.nabu.casa` |
| `HA_TOKEN` | yes | yes | Long-lived access token |
| `HA_WOL_ENTITY` | no | no | `button.*` or `switch.*` to use by default, preferred over `HA_WOL_MAC`. It may come from another integration, e.g. a template switch |
| `HA_WOL_MAC` | no | no | MAC address of the computer to wake by default |

WorkMux builds the plugin only after the required fields are set. The token is never logged or returned.

### Network

The plugin's container must reach `HA_URL`. Two ways:

- **Local address:** the plugin runs on a Docker host in the same network as Home Assistant; in WorkMux pin the plugin
  to that host (the docker host of the project's plugin settings). Use the IP address and give Home Assistant a DHCP
  reservation: `homeassistant.local` is an mDNS name and usually does not resolve inside a container. The Docker host
  must not be the computer you want to wake.
- **Public HTTPS URL:** Home Assistant Cloud (Nabu Casa) or your own reverse proxy with a certificate of a public
  authority; the plugin then runs on any Docker host. Do not use plain `http://` over the internet, it would send the
  token unencrypted.

`HA_URL` must be the final address: the plugin does not follow redirects. Every request has a 10 s timeout and is
never repeated.

## Set up the computer

1. **BIOS/UEFI:** turn on Wake on LAN (also "Power on by PCI-E", "Resume by LAN") and turn off ErP / Deep Sleep, which
   cut the power of the network card.
2. **Network card in Windows:** Device Manager → the network card → Power Management: allow the device to wake the
   computer, only by a magic packet; Advanced: Wake on Magic Packet = Enabled.
3. **Windows Fast Startup** can block waking from a shutdown: turn it off in Control Panel → Power Options → Choose
   what the power buttons do.
4. **Linux:** `ethtool -s <interface> wol g` (check with `ethtool <interface>`: `Wake-on: g`) and make it permanent in
   the network configuration.
5. Use a **cable**; Wake on LAN over Wi-Fi mostly does not work. Take the MAC address of the wired card.
6. **Another subnet or VLAN:** the default broadcast `255.255.255.255` stays in the network of Home Assistant. Set the
   broadcast address of the computer's subnet (e.g. `192.168.2.255`) and allow directed broadcasts on the router.

## Troubleshooting

| Error | What to do |
| --- | --- |
| The token is refused (HTTP 401) | Create a new long-lived access token and update `HA_TOKEN` |
| The token is valid, but its user may not call … | Use a token of an administrator, or set `HA_WOL_ENTITY` |
| HTTP 403 | Remove the plugin's address from `ip_bans.yaml` and restart Home Assistant; check the proxy |
| HTTP 400 through a reverse proxy | Add the proxy to `http.trusted_proxies` in `configuration.yaml` |
| Cannot resolve the name / cannot reach | Use the IP address, check the port and the Docker host (see Network) |
| The Wake on LAN integration is not loaded | Add the integration (see Set up Home Assistant) |
| Sent, but the computer stays off | Try the button in Home Assistant itself; then check the computer's settings above and the broadcast address |

## Development

```bash
npm ci
npm test               # the tools against a mock Home Assistant
npm run mock -- 8123   # the mock alone, tokens mock-admin / mock-user, recorded requests on /_state
```

`HA_TIMEOUT_MS` (default 10000) overrides the timeout of one request. Waking a physical computer has not been
verified yet.
