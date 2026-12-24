# X-Proxy

A small Chrome extension that saves your proxies and switches between them in one click.

![X-Proxy in the light and dark themes](docs/screenshot.png)

## Install

1. Download this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.

Needs Chrome 123 or newer. There is nothing to build.

## Use

- **Add** a proxy with +. You can paste a full address, such as `https://user:pass@host:8443` or `host:port:user:pass`, into the host box.
- **Click** a saved proxy to connect. Click another to switch.
- **The switch** turns the proxy off, which returns Chrome to its normal network settings.
- **Skip the proxy for** takes addresses that should connect directly, separated by commas. Chrome always skips `localhost`.

## Protocols

| Protocol | Username and password |
| --- | --- |
| HTTP | Yes |
| HTTPS | Yes |
| SOCKS4 | No |
| SOCKS5 | No |

Chrome [has no sign-in for SOCKS proxies](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md), so no extension can add it. Chrome's extension documentation also lists `quic`, but Chromium 159 turns that setting into plain HTTP, so X-Proxy leaves it out.

## Privacy

- Proxies and their passwords stay in this Chrome profile. They are not synced, and Chrome stores them unencrypted.
- When you connect or open the popup with the proxy on, X-Proxy loads `https://www.gstatic.com/generate_204` through the proxy to check it. It sends nothing anywhere else.
- Access to all sites is needed so Chrome lets the extension answer the proxy's sign-in request. X-Proxy does not read pages.
- To use it in Incognito with a saved sign-in, turn on **Allow in Incognito** in the extension's details.

## Test

```sh
npm install
npx playwright install chromium
npm test
```

The tests load the extension in Chromium and send traffic through local HTTP, HTTPS, SOCKS4 and SOCKS5 proxies. They need `openssl`.

The [Geist](https://github.com/vercel/geist-font) typeface is included under the [SIL Open Font License](extension/fonts/OFL.txt).
