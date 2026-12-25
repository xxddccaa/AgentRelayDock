import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function filesIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

function localReferences(source) {
  const rendered = source.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, "");
  return [
    ...rendered.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g),
    ...rendered.matchAll(/(?:src|srcset|href)="([^"]+)"/g),
  ]
    .map((match) => match[1].replace(/[#?].*$/, ""))
    .filter((target) => target && !/^(?:[a-z]+:|\/)/i.test(target));
}

test("README language links and local assets remain resolvable", () => {
  const readme = resolve(root, "README.md");
  const languages = localReferences(readFileSync(readme, "utf8"))
    .filter((target) => /README\.[^/]+\.md$/.test(target))
    .map((target) => resolve(root, target));
  assert.deepEqual([...new Set(languages)], [resolve(root, "docs/readme/README.zh.md")]);
  for (const file of new Set([readme, ...languages])) {
    assert.ok(existsSync(file), `missing README ${file}`);
    for (const target of localReferences(readFileSync(file, "utf8"))) {
      assert.ok(existsSync(resolve(dirname(file), target)), `${file} links to missing ${target}`);
    }
  }
});

test("Playwright configurations resolve their original test directories", () => {
  const configs = [
    ...readdirSync(root).map((name) => resolve(root, name)),
    ...filesIn(resolve(root, "e2e")),
  ].filter((file) => /playwright(?:\.[^/]+)?\.config\.ts$/.test(file));
  assert.equal(configs.length, 3);
  for (const file of configs) {
    const match = readFileSync(file, "utf8").match(/testDir:\s*"([^"]+)"/);
    assert.ok(match, `${file} needs a test directory`);
    const directory = resolve(dirname(file), match[1]);
    assert.ok(existsSync(directory), `${file} has missing test directory ${directory}`);
    assert.ok([resolve(root, "e2e"), resolve(root, "e2e/perf")].includes(directory));
  }
});

test("release and self-host builds use existing Dockerfiles with the repository context", () => {
  const workflow = parse(readFileSync(resolve(root, ".github/workflows/release.yml"), "utf8"));
  const releaseBuilds = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.uses?.startsWith("docker/build-push-action"))
    .map((step) => ({ context: step.with.context, dockerfile: step.with.file }));
  const compose = parse(readFileSync(resolve(root, "docker-compose.selfhost.build.yml"), "utf8"));
  const composeBuilds = Object.values(compose.services).map((service) => service.build);
  assert.ok(releaseBuilds.length >= 3);
  assert.equal(composeBuilds.length, 3);
  for (const build of [...releaseBuilds, ...composeBuilds]) {
    assert.equal(resolve(root, build.context), root);
    assert.ok(existsSync(resolve(root, build.dockerfile)), `missing Dockerfile ${build.dockerfile}`);
  }
});
