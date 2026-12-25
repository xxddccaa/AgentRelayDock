import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = resolve(root, ".github/workflows");
const ALLOWED_TRIGGERS = new Set(["workflow_dispatch", "workflow_call"]);
const DISALLOWED_TRIGGERS = new Set(["schedule", "cron", "push", "pull_request"]);

function extractTriggers(on, file) {
  if (typeof on === "string") {
    assert.ok(on.trim().length > 0, `${file} has an empty "on" trigger string`);
    return [on];
  }
  if (Array.isArray(on)) {
    assert.ok(on.length > 0, `${file} has an empty "on" trigger array`);
    return on.map((entry, index) => {
      assert.equal(typeof entry, "string", `${file} has non-string trigger at on[${index}]`);
      assert.ok(entry.trim().length > 0, `${file} has empty trigger at on[${index}]`);
      return entry;
    });
  }
  if (on && typeof on === "object") {
    const keys = Object.keys(on);
    assert.ok(keys.length > 0, `${file} has an empty "on" trigger object`);
    return keys;
  }
  assert.fail(`${file} is missing a valid "on" trigger definition`);
}

function assertNoCronKey(value, file, path = "on") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCronKey(item, file, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      assert.notEqual(key, "cron", `${file} must not declare a "cron" key at ${path}.${key}`);
      assertNoCronKey(nested, file, `${path}.${key}`);
    }
  }
}

test("all GitHub Actions workflows only allow manual triggers", () => {
  const workflowFiles = readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  assert.ok(workflowFiles.length > 0, `expected workflow files in ${workflowsDir}`);

  for (const name of workflowFiles) {
    const workflow = parse(readFileSync(resolve(workflowsDir, name), "utf8"));
    assert.ok(workflow && typeof workflow === "object", `${name} must parse to a YAML object`);

    const triggers = extractTriggers(workflow.on, name);
    for (const trigger of triggers) {
      assert.ok(
        !DISALLOWED_TRIGGERS.has(trigger),
        `${name} contains disallowed automatic trigger "${trigger}"`,
      );
      assert.ok(
        ALLOWED_TRIGGERS.has(trigger),
        `${name} contains non-manual trigger "${trigger}" (allowed: ${[...ALLOWED_TRIGGERS].join(", ")})`,
      );
    }

    if (workflow.on && typeof workflow.on === "object" && !Array.isArray(workflow.on)) {
      assertNoCronKey(workflow.on, name);
    }
  }
});
