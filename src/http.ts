import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import process from "node:process";
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { prepareMcpServer } from "./server.ts";

export const MCP_PATH = "/mcp";
export const DEFAULT_HTTP_HOST = "127.0.0.1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export interface HttpServeOptions {
  configPath?: string;
  port: number;
  host?: string;
  allowedHosts?: string[];
}

export interface HttpServer {
  url: string;
  close: () => Promise<void>;
}

export async function serveHttp(
  options: HttpServeOptions,
): Promise<HttpServer> {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const allowedHosts = options.allowedHosts ?? [];
  const loopback = LOOPBACK_HOSTS.has(host);
  if (!loopback && allowedHosts.length === 0) {
    throw new Error(
      `--host ${host} is not a loopback address; name each accepted Host header with --allowed-host`,
    );
  }
  const validateHost =
    allowedHosts.length > 0
      ? hostHeaderValidation(allowedHosts)
      : localhostHostValidation();
  const validateOrigin =
    allowedHosts.length > 0
      ? originValidation(allowedHosts)
      : localhostOriginValidation();

  const { createServer: createMcp, closeSessions } = await prepareMcpServer(
    options.configPath,
  );
  const handler = createMcpHandler(createMcp);
  const nodeHandler = toNodeHandler(handler);
  const server = createServer((req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path !== MCP_PATH) {
      res.writeHead(404).end();
      return;
    }
    void nodeHandler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const urlHost = host.includes(":") ? `[${host}]` : host;

  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      await handler.close();
      server.closeAllConnections();
      await closed;
      await closeSessions();
    })();
    return closing;
  };
  return { url: `http://${urlHost}:${port}${MCP_PATH}`, close };
}

export async function startHttpServer(
  options: HttpServeOptions,
): Promise<void> {
  const server = await serveHttp(options);
  const closeAndExit = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", closeAndExit);
  process.on("SIGTERM", closeAndExit);
  console.error(`acp-mcp listening on ${server.url}`);
}
