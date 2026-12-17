import { test } from "node:test";
import process from "node:process";
import { fileURLToPath } from "node:url";
import * as nodeFs from "#fs";
import { parseCliArgs, runCli } from "../src/cli.ts";
import { type HttpServeOptions, serveHttp } from "../src/http.ts";

const separator = process.platform === "win32" ? "\\" : "/";

async function fakeAgentConfig() {
  const dir = await nodeFs.makeTempDir({ prefix: "acp-mcp-http-" });
  const configPath = `${dir}${separator}config.json`;
  const pidFile = `${dir}${separator}agent.pid`;
  const fixture = fileURLToPath(
    new URL("./fixtures/fake_acp_agent.ts", import.meta.url),
  );
  await nodeFs.writeText(
    configPath,
    JSON.stringify({
      agents: {
        fake: {
          command: process.execPath,
          args: [fixture, "--exit-on-close", `--pid-file=${pidFile}`],
        },
      },
    }),
  );
  return { dir, configPath, pidFile };
}

function rpc(url: string, headers: Record<string, string> = {}) {
  let nextId = 0;
  return async (method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
    });
    const body = await response.text();
    if (!response.ok) return { status: response.status, body };
    const json = body.startsWith("{")
      ? body
      : (
          body.split("\n").find((line) => line.startsWith("data: ")) ?? ""
        ).slice(6);
    return { status: response.status, message: JSON.parse(json) };
  };
}

function toolJson(message: unknown) {
  const result = (message as { result: { content: Array<{ text: string }> } })
    .result;
  return JSON.parse(result.content[0].text);
}

async function agentAlive(pidFile: string) {
  const pid = Number(await nodeFs.readText(pidFile));
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("HTTP requests share one set of sessions, and close stops the agents", async () => {
  const { dir, configPath, pidFile } = await fakeAgentConfig();
  const server = await serveHttp({ configPath, port: 0 });
  try {
    const request = rpc(server.url);
    const tools = await request("tools/list");
    const names = (
      tools.message as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    if (!names.includes("start_session") || !names.includes("get_events")) {
      throw new Error("HTTP tools/list did not return the acp-mcp tools");
    }

    const started = await request("tools/call", {
      name: "start_session",
      arguments: { agentId: "fake", cwd: dir },
    });
    const { sessionId } = toolJson(started.message) as { sessionId: string };

    const listed = await rpc(server.url)("tools/call", {
      name: "list_sessions",
      arguments: {},
    });
    const sessions = toolJson(listed.message) as Array<{ id: string }>;
    if (sessions.length !== 1 || sessions[0].id !== sessionId) {
      throw new Error("A later HTTP request did not see the started session");
    }
    if (!(await agentAlive(pidFile))) {
      throw new Error("The agent process was not running after start_session");
    }
  } finally {
    await server.close();
  }
  for (let i = 0; i < 100 && (await agentAlive(pidFile)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (await agentAlive(pidFile)) {
    throw new Error("Closing the HTTP server left the agent process running");
  }
});

test("HTTP server answers only /mcp and only an accepted Host header", async () => {
  const { configPath } = await fakeAgentConfig();
  const server = await serveHttp({ configPath, port: 0 });
  try {
    const wrongPath = await fetch(server.url.replace(/\/mcp$/, "/other"));
    await wrongPath.body?.cancel();
    if (wrongPath.status !== 404) {
      throw new Error(
        `Expected 404 outside /mcp, received ${wrongPath.status}`,
      );
    }
  } finally {
    await server.close();
  }

  const named = await serveHttp({
    configPath,
    port: 0,
    allowedHosts: ["acp.example.test"],
  });
  try {
    const rejected = await rpc(named.url)("tools/list");
    if (rejected.status !== 403) {
      throw new Error(
        `Expected 403 for an unlisted Host, received ${rejected.status}`,
      );
    }
  } finally {
    await named.close();
  }
});

test("a non-loopback bind requires --allowed-host", async () => {
  const { configPath } = await fakeAgentConfig();
  let message = "";
  try {
    const server = await serveHttp({ configPath, port: 0, host: "0.0.0.0" });
    await server.close();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (!message.includes("--allowed-host")) {
    throw new Error("Binding 0.0.0.0 without --allowed-host did not fail");
  }
});

test("--http options parse into an HTTP serve command", async () => {
  const command = parseCliArgs([
    "--http",
    "8080",
    "--host",
    "0.0.0.0",
    "--allowed-host",
    "acp.example.test",
    "--allowed-host",
    "acp-mcp",
    "--config",
    "config.json",
  ]);
  const expected = {
    kind: "serve-http",
    configPath: "config.json",
    port: 8080,
    host: "0.0.0.0",
    allowedHosts: ["acp.example.test", "acp-mcp"],
  };
  if (JSON.stringify(command) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected command: ${JSON.stringify(command)}`);
  }

  const started: HttpServeOptions[] = [];
  const stdio: Array<string | undefined> = [];
  const code = await runCli(["--http", "0"], {
    startServer: (configPath) => {
      stdio.push(configPath);
      return Promise.resolve();
    },
    startHttpServer: (options) => {
      started.push(options);
      return Promise.resolve();
    },
  });
  if (
    code !== 0 ||
    stdio.length ||
    started.length !== 1 ||
    started[0].port !== 0
  ) {
    throw new Error("--http did not start only the HTTP server");
  }
});

test("malformed HTTP options fail without serving", async () => {
  const cases = [
    { args: ["--http"], expected: "--http requires a value" },
    { args: ["--http", "http"], expected: "--http requires a port" },
    { args: ["--http", "70000"], expected: "--http requires a port" },
    {
      args: ["--http", "1", "--http", "2"],
      expected: "--http was given more than once",
    },
    { args: ["--host", "0.0.0.0"], expected: "require --http <port>" },
    {
      args: ["--http", "1", "--unknown"],
      expected: "Unknown option: --unknown",
    },
  ];
  for (const { args, expected } of cases) {
    const stderr: string[] = [];
    let served = false;
    const serve = () => {
      served = true;
      return Promise.resolve();
    };
    const code = await runCli(args, {
      startServer: serve,
      startHttpServer: serve,
      writeStderr: (text) => stderr.push(text),
    });
    if (code !== 2 || served || !stderr[0]?.includes(expected)) {
      throw new Error(`${args.join(" ")} did not fail clearly without serving`);
    }
  }
});
