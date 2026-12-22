import http from "node:http";
import net from "node:net";

const FROM_PROXY = new Set(["cf-ipcountry", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);
const plain = (address) => (address ?? "").trim().replace(/^::ffff:(?=\d+\.)/i, "").replace(/^\[(.*)\](?::\d+)?$/, "$1");

export function addressOf(headers, socketAddress, trustProxy) {
  const last = trustProxy ? plain(String(headers["x-forwarded-for"] ?? "").split(",").at(-1)) : "";
  return net.isIP(last) ? last : plain(socketAddress);
}

export function passedOn(rawHeaders, address, trustProxy) {
  const kept = [];
  for (let at = 0; at < rawHeaders.length; at += 2) {
    const name = rawHeaders[at].toLowerCase();
    if (name.startsWith("mf-") || name === "cf-connecting-ip" || (!trustProxy && FROM_PROXY.has(name))) continue;
    kept.push(rawHeaders[at], rawHeaders[at + 1]);
  }
  if (address) kept.push("CF-Connecting-IP", address);
  return kept;
}

const STALLED_MS = 60_000;

function onStall(request, stallMs, stalled) {
  let quiet;
  const wait = () => {
    clearTimeout(quiet);
    quiet = setTimeout(() => (request.isPaused() ? wait() : stalled()), stallMs);
  };
  const done = () => clearTimeout(quiet);
  request.on("data", wait);
  request.on("end", done);
  request.on("close", done);
  wait();
  return done;
}

export function openFront({ host, port, target, trustProxy = false, stallMs = STALLED_MS }) {
  const agent = new http.Agent({ keepAlive: true });
  const onward = (request) => {
    const to = target();
    const headers = passedOn(request.rawHeaders, addressOf(request.headers, request.socket.remoteAddress, trustProxy), trustProxy);
    return { host: to.hostname, port: to.port, method: request.method, path: request.url, headers, setHost: false };
  };
  const front = http.createServer({ requestTimeout: 0 }, (request, response) => {
    const passed = http.request({ ...onward(request), agent }, (answer) => {
      settle();
      const early = !request.complete;
      response.writeHead(answer.statusCode, answer.statusMessage, answer.rawHeaders);
      answer.pipe(response);
      answer.on("error", () => response.destroy());
      if (early) {
        request.unpipe(passed);
        request.resume();
        answer.on("end", () => passed.destroy());
      }
    });
    const settle = onStall(request, stallMs, () => {
      response.writeHead(408, { "Content-Type": "application/json", Connection: "close" });
      response.end(JSON.stringify({ error: { message: "The rest of the request never arrived. Send it again.", type: "invalid_request_error", param: null, code: "request_incomplete" } }), () => request.destroy());
      passed.destroy();
    });
    passed.on("error", () => {
      settle();
      if (response.writableEnded) return;
      if (response.headersSent) return response.destroy();
      response.writeHead(502, { "Content-Type": "application/json", "Retry-After": "2" });
      response.end(JSON.stringify({ error: { message: "The server is starting or stopping. Try again in a moment.", type: "server_error", code: "unavailable" } }));
    });
    response.on("close", () => {
      if (!response.writableFinished) passed.destroy();
    });
    request.pipe(passed);
  });
  front.on("upgrade", (request, socket, head) => {
    const passed = http.request(onward(request));
    const end = () => {
      socket.destroy();
      passed.destroy();
    };
    passed.on("upgrade", (answer, far, farHead) => {
      const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
      for (let at = 0; at < answer.rawHeaders.length; at += 2) lines.push(`${answer.rawHeaders[at]}: ${answer.rawHeaders[at + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (farHead.length > 0) socket.write(farHead);
      if (head.length > 0) far.write(head);
      for (const [one, other] of [[socket, far], [far, socket]]) {
        one.setTimeout(0);
        one.on("error", () => other.destroy());
        one.on("close", () => other.destroy());
        one.pipe(other);
      }
    });
    passed.on("response", (answer) => {
      socket.write(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nConnection: close\r\nContent-Type: ${answer.headers["content-type"] ?? "text/plain"}\r\n\r\n`);
      answer.pipe(socket);
    });
    passed.on("error", end);
    socket.on("error", end);
    passed.end();
  });
  return new Promise((resolve, reject) => {
    front.once("error", reject);
    front.listen(port, host, () => resolve(front));
  });
}
