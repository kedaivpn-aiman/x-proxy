// Pure helpers shared by the popup and the service worker. No chrome.* calls here.

// Chrome signs in to HTTP and HTTPS proxies only. It has no SOCKS authentication.
export const SCHEMES = {
  http: { label: "HTTP", port: 80, auth: true },
  https: { label: "HTTPS", port: 443, auth: true },
  socks4: { label: "SOCKS4", port: 1080, auth: false },
  socks5: { label: "SOCKS5", port: 1080, auth: false },
};

const ALIASES = { socks: "socks5", socks5h: "socks5", socks4a: "socks4" };

/** Returns the host in the form Chrome expects (no brackets on IPv6), or null. */
export function cleanHost(input) {
  let host = String(input ?? "").trim();
  if (!host || /[\s/?#@\\%]/.test(host)) return null;
  const bare = host.replace(/^\[(.*)\]$/, "$1");
  const isV6 = bare.includes(":");
  try {
    host = new URL(`http://${isV6 ? `[${bare}]` : bare}`).hostname;
  } catch {
    return null;
  }
  if (isV6) return host.slice(1, -1);
  return /^[a-z0-9._-]+$/.test(host) ? host : null;
}

export function cleanPort(input) {
  const text = String(input ?? "").trim();
  const port = Number(text);
  return /^\d+$/.test(text) && port >= 1 && port <= 65535 ? port : null;
}

export function splitBypass(input) {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  return [...new Set(list.map((rule) => rule.trim()).filter(Boolean))];
}

/** Checks a form or stored entry. Returns { proxy } or { errors } keyed by field. */
export function validate(input) {
  const errors = {};
  const scheme = SCHEMES[input.scheme] ? input.scheme : null;
  if (!scheme) errors.scheme = "Pick a protocol";

  const host = cleanHost(input.host);
  if (!host) errors.host = String(input.host ?? "").trim() ? "Not a valid host or IP" : "Enter a host or IP";

  const port = cleanPort(input.port);
  if (!port) errors.port = "1 to 65535";

  const bypass = splitBypass(input.bypass);
  const badRule = bypass.find((rule) => !/^[\w.*:/[\]<>-]+$/.test(rule));
  if (badRule) errors.bypass = `“${badRule}” isn't a valid address`;

  const auth = scheme && SCHEMES[scheme].auth;
  const username = auth ? String(input.username ?? "") : "";
  const password = auth ? String(input.password ?? "") : "";
  if (password && !username) errors.username = "Enter a username";

  if (Object.keys(errors).length) return { errors };
  const name = String(input.name ?? "").trim().slice(0, 60) || host;
  return { proxy: { name, scheme, host, port, username, password, bypass } };
}

/**
 * Reads a pasted proxy address. Accepts scheme://user:pass@host:port with any part
 * but the host left out, and host:port:user:pass. Returns null for anything else.
 */
export function parseAddress(text) {
  let rest = String(text ?? "").trim();
  const found = {};

  const scheme = rest.match(/^([a-z][a-z0-9]*):\/\//i);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    found.scheme = ALIASES[name] ?? name;
    if (!SCHEMES[found.scheme]) return null;
    rest = rest.slice(scheme[0].length);
  }
  rest = rest.replace(/\/$/, "");

  const at = rest.lastIndexOf("@");
  if (at >= 0) {
    const [user, ...pass] = rest.slice(0, at).split(":");
    found.username = decode(user);
    found.password = decode(pass.join(":"));
    rest = rest.slice(at + 1);
  }

  const parts = rest.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+)(?::([^:]+):(.+))?)?$/);
  // A bare number is the start of an IPv6 address, not a host.
  if (!parts || /^\d+$/.test(parts[1]) || !cleanHost(parts[1])) return null;
  found.host = cleanHost(parts[1]);
  if (parts[2]) {
    if (!cleanPort(parts[2])) return null;
    found.port = Number(parts[2]);
  } else if (scheme) {
    found.port = SCHEMES[found.scheme].port;
  }
  if (parts[3]) {
    if (at >= 0) return null;
    found.username = parts[3];
    found.password = parts[4];
  }
  return found;
}

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The value chrome.proxy.settings.set() takes. */
export function toChromeConfig({ scheme, host, port, bypass }) {
  return {
    mode: "fixed_servers",
    rules: { singleProxy: { scheme, host, port }, bypassList: bypass ?? [] },
  };
}

export function formatAddress({ host, port }) {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

const REASONS = {
  "net::ERR_PROXY_CONNECTION_FAILED": "Can't reach this proxy",
  "net::ERR_SOCKS_CONNECTION_FAILED": "SOCKS connection refused",
  "net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE": "Proxy can't reach the internet",
  "net::ERR_TUNNEL_CONNECTION_FAILED": "Proxy refused the connection",
  "net::ERR_PROXY_CERTIFICATE_INVALID": "Proxy certificate isn't trusted",
};

export function explainError(code) {
  return REASONS[code] ?? "No response through this proxy";
}
