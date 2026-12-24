import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanHost, cleanPort, formatAddress, parseAddress, toChromeConfig, validate } from "../extension/lib/proxy.js";

test("hosts", () => {
  assert.equal(cleanHost(" Proxy.Example.COM "), "proxy.example.com");
  assert.equal(cleanHost("10.0.0.1"), "10.0.0.1");
  assert.equal(cleanHost("[::1]"), "::1");
  assert.equal(cleanHost("2001:db8::1"), "2001:db8::1");
  assert.equal(cleanHost("bücher.example"), "xn--bcher-kva.example");
  for (const bad of ["", " ", "a b", "http://x", "x/y", "999.1.1.1", "user@x", null]) {
    assert.equal(cleanHost(bad), null, String(bad));
  }
});

test("ports", () => {
  assert.equal(cleanPort("1"), 1);
  assert.equal(cleanPort("65535"), 65535);
  for (const bad of ["0", "65536", "80a", "1.5", "-1", ""]) assert.equal(cleanPort(bad), null, bad);
});

test("pasted addresses", () => {
  assert.deepEqual(parseAddress("socks5://1.2.3.4:9050"), { scheme: "socks5", host: "1.2.3.4", port: 9050 });
  assert.deepEqual(parseAddress("https://u:p%40ss@proxy.test:8443/"), {
    scheme: "https", username: "u", password: "p@ss", host: "proxy.test", port: 8443,
  });
  assert.deepEqual(parseAddress("1.2.3.4:8080:user:pa:ss"), { host: "1.2.3.4", port: 8080, username: "user", password: "pa:ss" });
  assert.deepEqual(parseAddress("socks5h://x.test"), { scheme: "socks5", host: "x.test", port: 1080 });
  assert.deepEqual(parseAddress("http://[::1]:3128"), { scheme: "http", host: "::1", port: 3128 });
  for (const bad of ["quic://x:1", "ftp://x:1", "x:99999", "", "2001:db8::1", "2001:1:2::3"]) assert.equal(parseAddress(bad), null, bad);
});

test("validation", () => {
  const good = { scheme: "http", host: "x.test", port: "8080" };
  assert.deepEqual(validate({ ...good, bypass: "*.a.test, 10.0.0.0/8 *.a.test" }).proxy, {
    name: "x.test", scheme: "http", host: "x.test", port: 8080, username: "", password: "", bypass: ["*.a.test", "10.0.0.0/8"],
  });
  assert.deepEqual(Object.keys(validate({ scheme: "quic", host: "", port: "", bypass: "a?b" }).errors), ["scheme", "host", "port", "bypass"]);
  assert.ok(validate({ ...good, password: "p" }).errors.username);
  const socks = validate({ ...good, scheme: "socks5", username: "u", password: "p" }).proxy;
  assert.equal(socks.username + socks.password, "", "SOCKS entries never store a sign-in");
});

test("Chrome settings", () => {
  assert.deepEqual(toChromeConfig({ scheme: "socks4", host: "h", port: 1, bypass: ["x"] }), {
    mode: "fixed_servers",
    rules: { singleProxy: { scheme: "socks4", host: "h", port: 1 }, bypassList: ["x"] },
  });
  assert.equal(formatAddress({ host: "::1", port: 80 }), "[::1]:80");
});
