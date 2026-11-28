import { Agent, createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server,
  type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { LocalgateControlApi } from "./localgateControlApi.ts";
import { LocalgateHeaderRewrite } from "./localgateHeaderRewrite.ts";
import { LocalgateHealth } from "./localgateHealth.ts";
import type { LocalgateReach, LocalgateRegistry, LocalgateRoute } from "./localgateRegistry.ts";
import { LocalgateStartPage } from "./localgateStartPage.ts";

export type LocalgateProxyOptions =
{
  port: number;
  // null keeps the proxy on loopback only, which is what a machine with no localgate config gets.
  lanIp: string | null;
  gracePeriodMs: number;
  onIdle: () => void;
};

export class LocalgateProxy
{
  // Node servers, Next included, close a kept-alive socket after 5 s without a request. Dropping ours after
  // 1 s keeps a page load on warm sockets while leaving the dev server's timer far behind.
  private static readonly idleSocketMsConst = 1_000;
  private static readonly replayableMethodsConst = ["GET", "HEAD", "OPTIONS"];

  private readonly servers: Server[] = [];
  private readonly upstreamAgent = new Agent({ keepAlive: true, timeout: LocalgateProxy.idleSocketMsConst });
  // An upgraded socket is handed to us and stops being tracked by the http server, so
  // closeAllConnections cannot reach it. The proxy keeps its own set, or a single open browser tab
  // holding an HMR websocket would keep it alive forever and defeat the self-exit.
  private readonly upgraded = new Set<Duplex>();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly registry: LocalgateRegistry;
  private readonly health: LocalgateHealth;
  private readonly controlApi: LocalgateControlApi;
  private readonly startPage: LocalgateStartPage;
  private readonly options: LocalgateProxyOptions;

  constructor(
    registry: LocalgateRegistry,
    health: LocalgateHealth,
    controlApi: LocalgateControlApi,
    startPage: LocalgateStartPage,
    options: LocalgateProxyOptions
  )
  {
    this.registry = registry;
    this.health = health;
    this.controlApi = controlApi;
    this.startPage = startPage;
    this.options = options;
  }

  async start(): Promise<void>
  {
    await this.listen("127.0.0.1", true);
    if (this.options.lanIp) await this.listen(this.options.lanIp, false);
    this.checkIdle();
  }

  // The ports actually bound, in listen order: loopback first, the LAN address second when there is
  // one. They differ from the requested port only when 0 was asked for (tests).
  boundPorts(): number[]
  {
    if (this.servers.length == 0) throw new Error("proxy is not listening");

    return this.servers.map(server =>
    {
      const address = server.address();
      if (!address || typeof address == "string") throw new Error("proxy is not listening");
      return address.port;
    });
  }

  async stop(): Promise<void>
  {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;

    // Without dropping live sockets the proxy would never finish closing: a browser tab holding an HMR
    // websocket keeps the server open forever, and the self-exit in `checkIdle` would never complete.
    for (const socket of this.upgraded) socket.destroy();
    this.upgraded.clear();
    for (const server of this.servers) server.closeAllConnections();

    await Promise.all(this.servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    this.servers.length = 0;
    this.upstreamAgent.destroy();
  }

  // Called after every control-API mutation: the proxy exists to serve routes, so when the last one goes
  // it has no reason to stay resident. The grace period is what keeps it alive across a restart, between
  // the child being killed and the new one registering.
  checkIdle(): void
  {
    if (this.idleTimer)
    {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    if (!this.registry.isEmpty()) return;

    this.idleTimer = setTimeout(() =>
    {
      this.idleTimer = null;
      if (this.registry.isEmpty()) this.options.onIdle();
    }, this.options.gracePeriodMs);
    this.idleTimer.unref();
  }

  private listen(address: string, loopback: boolean): Promise<void>
  {
    const reachedFrom: LocalgateReach = loopback ? "loopback" : "lan";
    const server = createServer((request, response) => void this.handleRequest(request, response, loopback, reachedFrom));
    server.on("upgrade", (request, socket, head) => this.handleUpgrade(request, socket, head, reachedFrom));

    return new Promise<void>((resolve, reject) =>
    {
      server.once("error", reject);
      server.listen(this.options.port, address, () =>
      {
        server.removeListener("error", reject);
        this.servers.push(server);
        resolve();
      });
    });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse, loopback: boolean,
    reachedFrom: LocalgateReach): Promise<void>
  {
    const requestUrl = request.url ?? "/";

    // The control API is loopback-only. On the LAN listener the path is just a path, and since no route
    // claims it the request falls through to the not-found answer below.
    if (loopback && LocalgateControlApi.handles(requestUrl))
      return this.controlApi.handle(request, response);

    // Before the table, not after it: the start page has no route, and a route that took its name would
    // shadow the page rather than the other way round. The registry refuses that name for this reason.
    if (this.startPage.handles(request.headers.host ?? "", reachedFrom))
      return this.startPage.handle(request, response, reachedFrom);

    const route = this.registry.byHostname(request.headers.host ?? "", reachedFrom);
    if (!route)
    {
      if (loopback) return LocalgateProxy.sendText(response, 404, this.indexPage(request.headers.host ?? ""));
      return LocalgateProxy.sendText(response, 404, LocalgateProxy.offMachineMessage(request.headers.host ?? ""));
    }

    this.forward(route, request, response);
  }

  private forward(route: LocalgateRoute, request: IncomingMessage, response: ServerResponse): void
  {
    // A route pointing at the proxy's own port turns every listener into a bridge to the loopback one:
    // the request comes back in as loopback, so a LAN caller reaches the control API, and any other path
    // loops until the machine runs out of sockets. Refused here rather than at each registration point,
    // because this is the one place every route is dialled from.
    if (this.boundPorts().includes(route.port))
      return LocalgateProxy.sendText(response, 502, `localgate: ${route.names[0]} points at localgate's own `
        + `port ${route.port}, which would only send the request back here. Point it at the port the `
        + "service actually listens on.\n");

    const headers = { ...request.headers };
    LocalgateHeaderRewrite.apply(request.url ?? "/", headers, request.headers.host ?? "", route.names[0]);

    // Only a request that may be sent twice takes a kept-alive socket: a body is streamed through once, and
    // a method that changes state must not run again because the first attempt might have reached the server.
    const replayable = LocalgateProxy.replayableMethodsConst.includes(request.method ?? "")
      && request.headers["content-length"] === undefined && request.headers["transfer-encoding"] === undefined;
    if (replayable) request.resume();
    this.dial(route, request, response, headers, replayable, false);
  }

  private dial(route: LocalgateRoute, request: IncomingMessage, response: ServerResponse, headers: OutgoingHttpHeaders,
    replayable: boolean, retry: boolean): void
  {
    const reuse = replayable && !retry;
    const upstream = httpRequest({
      host: "127.0.0.1",
      port: route.port,
      method: request.method,
      path: request.url,
      headers,
      agent: reuse ? this.upstreamAgent : false
    });

    upstream.setTimeout(LocalgateHealth.requestTimeoutMs(), () =>
    {
      upstream.destroy();
      if (response.headersSent) return;
      this.health.noteTimeout(route);
      LocalgateProxy.sendText(response, 504, this.health.unresponsiveMessage(route));
    });

    upstream.once("response", upstreamResponse =>
    {
      // A stream that stays open on purpose (SSE, a long poll) must not be judged unresponsive, so the
      // inactivity timeout only guards the wait for the first byte.
      upstream.setTimeout(0);
      this.health.noteSuccess(route);
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    });

    // pipe() only unpipes when the browser goes away, it never ends the source. Without this an SSE
    // stream or a long poll stays open on the dev server after a refresh, and the handler there never
    // sees its request aborted. The same close covers a browser that leaves mid-upload or mid-wait.
    response.once("close", () =>
    {
      if (!response.writableFinished) upstream.destroy();
    });

    upstream.once("error", (error: NodeJS.ErrnoException) =>
    {
      // The browser left and the close above tore the request down. That reset says nothing about the
      // dev server, so it must not move the route to starting or dead.
      if (response.destroyed) return;

      if (response.headersSent)
      {
        response.destroy();
        return;
      }

      // The dev server closed a kept-alive socket while this request was on its way. A server whose event
      // loop is blocked (a debugger, a long compile) runs its idle timer late, so the close can come seconds
      // after the request arrived. The reset says nothing about the route, so the request goes once more on
      // a fresh connection before the route is judged.
      if (reuse && upstream.reusedSocket && error.code == "ECONNRESET")
        return this.dial(route, request, response, headers, replayable, true);

      if (error.code == "ECONNREFUSED" || error.code == "ECONNRESET")
      {
        this.health.noteConnectionRefused(route);
        const state = this.registry.byId(route.id)?.state;
        const message = state == "starting" ? this.health.startingMessage(route) : this.health.deadMessage(route);
        return LocalgateProxy.sendText(response, 503, message);
      }

      LocalgateProxy.sendText(response, 502, `localgate: upstream error for ${route.names[0]}: ${error.message}\n`);
    });

    // A replayable request has already ended by the time of a retry, so piping it would never end the new one.
    if (replayable) upstream.end();
    else request.pipe(upstream);
  }

  // Hot module reload runs over a websocket, so the upgrade has to be proxied or every edit needs a
  // manual reload. It carries the reach for the same reason a plain request does: an upgrade is a
  // request first, and a listener that refuses a name must refuse it here too.
  private handleUpgrade(request: IncomingMessage, clientSocket: Duplex, head: Buffer,
    reachedFrom: LocalgateReach): void
  {
    const route = this.registry.byHostname(request.headers.host ?? "", reachedFrom);
    if (!route)
    {
      clientSocket.destroy();
      return;
    }

    const headers = { ...request.headers };
    LocalgateHeaderRewrite.apply(request.url ?? "/", headers, request.headers.host ?? "", route.names[0]);

    const upstream = httpRequest({
      host: "127.0.0.1",
      port: route.port,
      method: request.method,
      path: request.url,
      headers
    });

    upstream.once("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) =>
    {
      const lines = [`HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? "Switching Protocols"}`];
      for (const [key, value] of Object.entries(upstreamResponse.headers))
        lines.push(`${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);

      clientSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);

      this.upgraded.add(clientSocket).add(upstreamSocket);
      const forget = () =>
      {
        this.upgraded.delete(clientSocket);
        this.upgraded.delete(upstreamSocket);
      };

      upstreamSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstreamSocket.destroy());
      upstreamSocket.once("close", forget);
      clientSocket.once("close", forget);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstream.once("error", () => clientSocket.destroy());
    // A browser that leaves before the dev server answers the handshake would otherwise leave the
    // upgrade request, and the socket it later yields, open on the dev server with nobody to pipe to.
    clientSocket.once("close", () => upstream.destroy());
    upstream.end();
  }

  // Nothing about what is running: this answer goes to the network. The `.localhost` hint is safe
  // because it is true of every machine, and it is the one mistake a colleague actually makes -
  // copying a URL that only ever meant "my own computer".
  private static offMachineMessage(requestedHost: string): string
  {
    const host = requestedHost.trim().toLowerCase().split(":")[0] ?? "";
    if (host.endsWith(".localhost"))
      return "localgate: no route for this hostname. Names on .localhost only ever mean the machine "
        + "asking, so this one cannot be served from here - ask for the shared name instead.\n";

    return "localgate: no route for this hostname\n";
  }

  private indexPage(requestedHost: string): string
  {
    const routes = this.registry.all();
    const lines = [`localgate: nothing is registered for "${requestedHost}".`, ""];

    if (routes.length == 0)
      lines.push("No routes. Start one with: localgate run npm run dev");
    else
    {
      lines.push("Active routes:");
      for (const route of routes)
        lines.push(`  ${route.names.join("  ")}  ->  127.0.0.1:${route.port}  [${route.state}]`);
    }

    // The port this request arrived on, not the configured one: the two differ when the proxy was asked
    // for an ephemeral port, and a hint pointing at a port nothing listens on is worse than no hint.
    lines.push("", `Every route, with its addresses: ${LocalgateStartPage.localUrl(this.boundPorts()[0])}`, "");
    return lines.join("\n");
  }

  private static sendText(response: ServerResponse, status: number, body: string): void
  {
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(body) });
    response.end(body);
  }
}
