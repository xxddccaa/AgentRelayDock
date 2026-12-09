import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../apps/web/package.json", import.meta.url), "utf8"));
const repositoryRoot = new URL("../", import.meta.url);

for (const [name, port, options, expected] of [
  ["default bundler", "", "", ["dev", "--port", "3000"]],
  ["configured port", "3100", "", ["dev", "--port", "3100"]],
  ["explicit webpack", "3100", "--webpack --hostname 127.0.0.1", ["dev", "--port", "3100", "--webpack", "--hostname", "127.0.0.1"]],
]) {
  test(`web development command preserves ${name}`, () => {
    const directory = mkdtempSync(join(tmpdir(), "web-dev-command-"));
    const output = join(directory, "args.json");
    try {
      writeFileSync(join(directory, "next"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(process.env.WEB_DEV_ARGS_OUTPUT, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
      const result = spawnSync("sh", ["-c", manifest.scripts.dev], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          FRONTEND_PORT: port,
          NEXT_DEV_ARGS: options,
          WEB_DEV_ARGS_OUTPUT: output,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), expected);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const [target, expectedArguments, remoteApiUrl, expectedUpstream] of [
  ["web-build", ["--filter", "@multica/web", "build", "--webpack"], "http://backend:8080", ""],
  ["web-start", ["--filter", "@multica/web", "start", "--port", "13349"], "", "http://localhost:18429"],
  ["web-start", ["--filter", "@multica/web", "start", "--port", "13349"], "http://backend:8080", "http://backend:8080"],
]) {
  test(`${target} keeps the API upstream server-side${remoteApiUrl ? " with an explicit upstream" : ""}`, () => {
    const directory = mkdtempSync(join(tmpdir(), "web-production-command-"));
    const output = join(directory, "args.json");
    try {
      writeFileSync(join(directory, "pnpm"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(process.env.WEB_DEV_ARGS_OUTPUT, JSON.stringify({args: process.argv.slice(2), nodeEnv: process.env.NODE_ENV, apiUrl: process.env.NEXT_PUBLIC_API_URL, wsUrl: process.env.NEXT_PUBLIC_WS_URL, remoteApiUrl: process.env.REMOTE_API_URL}));\n`, { mode: 0o755 });
      const result = spawnSync("make", ["-s", target, `ENV_FILE=${join(directory, "missing.env")}`, "FRONTEND_PORT=13349"], {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          NODE_ENV: "development",
          NEXT_PUBLIC_API_URL: "http://localhost:18429",
          NEXT_PUBLIC_WS_URL: "ws://localhost:18429/ws",
          REMOTE_API_URL: remoteApiUrl,
          WEB_DEV_ARGS_OUTPUT: output,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const actual = JSON.parse(readFileSync(output, "utf8"));
      assert.deepEqual(actual.args, expectedArguments);
      assert.equal(actual.nodeEnv, "production");
      assert.equal(actual.apiUrl, "");
      assert.equal(actual.wsUrl, "");
      assert.equal(actual.remoteApiUrl, expectedUpstream);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
