// Local stand-ins for the internet: one web server, and a proxy for each protocol.
// Every proxy records what it was asked for, then sends the traffic to the web server.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

/** A throwaway certificate, and the fingerprint Chromium needs to trust it. */
export function makeCertificate() {
  const dir = mkdtempSync(join(tmpdir(), "x-proxy-cert-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
    "-keyout", key, "-out", cert, "-subj", "/CN=x-proxy test",
    "-addext", "subjectAltName=DNS:*.test,DNS:www.gstatic.com,DNS:localhost,IP:127.0.0.1",
  ], { stdio: "ignore" });
  const pem = readFileSync(cert);
  const spki = createPublicKey(new X509Certificate(pem).publicKey.export({ type: "spki", format: "pem" }))
    .export({ type: "spki", format: "der" });
  return { key: readFileSync(key), cert: pem, spki: createHash("sha256").update(spki).digest("base64") };
}

export async function startWeb(tls) {
  const hits = [];
  const handler = (req, res) => {
    hits.push({ host: req.headers.host, url: req.url, headers: req.headers });
    if (req.url === "/generate_204") return res.writeHead(204).end();
    if (req.url === "/site-login") {
      return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="site"' }).end("site login");
    }
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end(`<title>ok</title>reached ${req.headers.host}`);
  };
  const plain = http.createServer(handler);
  const secure = https.createServer(tls, handler);
  const stop = () => {
    for (const server of [plain, secure]) {
      server.close();
      server.closeAllConnections();
    }
  };
  return { hits, stop, httpPort: await listen(plain), httpsPort: await listen(secure) };
}

/**
 * Starts a proxy. `auth` is "user:password" for HTTP and HTTPS proxies.
 * `log` holds one entry per request: { type, target, authorized }.
 */
export async function startProxy(scheme, { web, tls, auth } = {}) {
  const log = [];
  const sockets = new Set();
  const dial = (port) =>
    net.connect(port === 443 ? web.httpsPort : port === 80 ? web.httpPort : port, "127.0.0.1");
  const join2 = (a, b) => {
    a.on("error", () => b.destroy());
    b.on("error", () => a.destroy());
    a.pipe(b).pipe(a);
  };

  const state = { scheme, log, auth, host: "127.0.0.1" };
  let server;

  if (scheme === "http" || scheme === "https") {
    const allowed = (req) =>
      !state.auth ||
      req.headers["proxy-authorization"] === "Basic " + Buffer.from(state.auth).toString("base64");
    const challenge = { "Proxy-Authenticate": 'Basic realm="test proxy"' };

    const onRequest = (req, res) => {
      const authorized = allowed(req);
      log.push({ type: "request", target: req.url, authorized });
      if (!authorized) return res.writeHead(407, challenge).end("proxy sign-in needed");
      const url = new URL(req.url);
      const headers = { ...req.headers };
      delete headers["proxy-authorization"];
      const upstream = http.request(
        { port: url.port ? Number(url.port) : web.httpPort, host: "127.0.0.1", path: url.pathname + url.search, method: req.method, headers },
        (reply) => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); },
      );
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
    };
    const onConnect = (req, socket, head) => {
      const authorized = allowed(req);
      log.push({ type: "connect", target: req.url, authorized });
      socket.on("error", () => {});
      if (!authorized) {
        return socket.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test proxy"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        );
      }
      const upstream = dial(Number(req.url.split(":").pop()));
      upstream.on("connect", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        if (head.length) upstream.write(head);
        join2(socket, upstream);
      });
      upstream.on("error", () => socket.destroy());
    };
    server = scheme === "http" ? http.createServer(onRequest) : https.createServer(tls, onRequest);
    server.on("connect", onConnect);
  } else {
    server = net.createServer((socket) => {
      socket.on("error", () => {});
      let buffer = Buffer.alloc(0);
      let greeted = false;
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer[0] === 4 && !greeted) {
          const end = buffer.indexOf(0, 8);
          if (buffer.length < 9 || end < 0) return;
          const port = buffer.readUInt16BE(2);
          log.push({ type: "socks4", target: `${[...buffer.subarray(4, 8)].join(".")}:${port}`, authorized: true });
          return open(port, end + 1, Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
        }
        if (buffer[0] !== 5) return socket.destroy();
        if (!greeted) {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
          state.methods = [...buffer.subarray(2, 2 + buffer[1])];
          buffer = buffer.subarray(2 + buffer[1]);
          greeted = true;
          socket.write(Buffer.from([5, state.auth ? 0xff : 0]));
          if (state.auth) { log.push({ type: "socks5", target: null, authorized: false }); return socket.end(); }
          if (!buffer.length) return;
        }
        if (buffer.length < 5) return;
        const kind = buffer[3];
        const size = kind === 1 ? 4 : kind === 4 ? 16 : buffer[4] + 1;
        if (buffer.length < 6 + size) return;
        const address = kind === 3 ? buffer.subarray(5, 4 + size).toString() : [...buffer.subarray(4, 4 + size)].join(".");
        const port = buffer.readUInt16BE(4 + size);
        log.push({ type: "socks5", target: `${address}:${port}`, authorized: true });
        open(port, 6 + size, Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      };
      const open = (port, used, reply) => {
        socket.off("data", onData);
        socket.pause();
        const rest = buffer.subarray(used);
        const upstream = dial(port);
        upstream.on("connect", () => {
          socket.write(reply);
          if (rest.length) upstream.write(rest);
          join2(socket, upstream);
        });
        upstream.on("error", () => socket.destroy());
      };
      socket.on("data", onData);
    });
  }

  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  state.port = await listen(server);
  state.stop = () => { for (const socket of sockets) socket.destroy(); return new Promise((done) => server.close(done)); };
  return state;
}
