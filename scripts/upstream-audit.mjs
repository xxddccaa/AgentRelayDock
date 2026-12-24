#!/usr/bin/env node
// Read-only upstream commit auditor for multica-ai/multica.
//
// Fetches recent commits from the GitHub API (or reads an offline JSON fixture
// via --commits-file), filters out already-ported and low-relevance commits
// (cloud, billing, marketing, storybook), classifies and scores high-value
// candidates (security, bugfix, daemon, perf), and prints a Markdown or JSON
// report suitable for Management AI review. Never modifies git remotes or pushes.
//
// Usage:
//   node scripts/upstream-audit.mjs --commits-file <json> [--json]
//   node scripts/upstream-audit.mjs [--repo multica-ai/multica] [--limit 30] [--json]
//   node scripts/upstream-audit.mjs [--against-git] [--known-shas a,b] [--no-git-check]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_REPO = "multica-ai/multica";
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const CATEGORY_RULES = [
  {
    name: "security",
    score: 100,
    scopePattern: /^(?:fix|feat|chore|refactor|sec|security)\((?:[^)]*\b)?(?:security|sec|redact|auth|authz|authn|crypto|csrf|xss|ssrf|permissions?|rbac|sanitize|secrets?|tokens?)\b[^)]*\):/i,
    textPattern: /\b(?:security|vulnerabilit(?:y|ies)|cve-\d{4}-\d+|redact(?:ed|ion|s|ing)?|secret(?:s)?\s+(?:leak|scan|mask|expos)|token(?:s)?\s+(?:leak|mask|expos)|credential(?:s)?\s+(?:leak|mask|expos)|xss|csrf|ssrf|sqli|sql\s+injection|command\s+injection|path\s+traversal|open\s+redirect|idor|rce|auth(?:entication|orization)?\s+bypass|privilege\s+escalation|sanitiz(?:e|es|ed|ing|ation)|timing\s+attack|prototype\s+pollution)\b/i,
    filePattern: /(?:^|\/)(?:redact|security|auth|authz|crypto|sanitize)(?:[_.-]|\/|$)/i,
  },
  {
    name: "bugfix",
    score: 60,
    scopePattern: /^(?:fix|hotfix|revert)(?:\([^)]*\))?!?:/i,
    textPattern: /\b(?:bugfix|bug\s*fix|regression|crash(?:es|ed|ing)?|panic(?:s|ked)?|deadlock(?:s)?|race\s+condition|data\s+race|memory\s+leak|nil\s+pointer|null\s+pointer|corruption|broken|freeze(?:s)?|hang(?:s|ing)?|retry\s+loop|duplicate\s+delivery|off-by-one)\b/i,
    filePattern: null,
  },
  {
    name: "daemon",
    score: 50,
    scopePattern: /^(?:fix|feat|perf|refactor)\((?:[^)]*\b)?(?:daemon|runtime|runner|pty|cli|mcp|worktree|sandbox|exec|agent-runner|task-runner)\b[^)]*\):/i,
    textPattern: /\b(?:daemon|runtime(?:s)?|agent\s+runner|pty|tmux|zellij|stdio|subprocess|child\s+process|heartbeat|reconnect(?:ion|ing)?|worktree(?:s)?|sandbox(?:es)?|task\s+claim|session\s+resume|claim\s+delivery|mcp\s+(?:server|transport|session))\b/i,
    filePattern: /(?:^|\/)(?:daemon|runtime|pty|worktree|sandbox|mcp)(?:[_.-]|\/|$)/i,
  },
  {
    name: "perf",
    score: 45,
    scopePattern: /^perf(?:\([^)]*\))?!?:/i,
    textPattern: /\b(?:perf|performance|latenc(?:y|ies)|throughput|optimi[zs](?:e|es|ed|ing|ation)|n\+1|alloc(?:ation|ations)?|memory\s+usage|cpu\s+usage|debounce|throttle|hot\s+path|batch(?:ed|ing)?|slow\s+query|query\s+plan|index(?:es|ing)?)\b/i,
    filePattern: null,
  },
];

const EXCLUSION_RULES = [
  {
    name: "storybook",
    scopePattern: /^\w+\((?:[^)]*\b)?storybook\b[^)]*\):/i,
    textPattern: /\bstorybook\b|\bstories\.tsx?\b/i,
    filePattern: /(?:^|\/)(?:apps\/storybook|\.storybook)(?:\/|$)|\.stories\./i,
  },
  {
    name: "marketing",
    scopePattern: /^\w+\((?:[^)]*\b)?(?:marketing|landing|pricing|seo|blog|promo|newsletter|waitlist|website)\b[^)]*\):/i,
    textPattern: /\b(?:marketing|landing\s+page|pricing\s+page|hero\s+banner|waitlist|newsletter|blog\s+post|seo|promo(?:tion|tional)?|homepage\s+copy|product\s+hunt)\b/i,
    filePattern: /(?:^|\/)(?:apps\/marketing|marketing|landing|pricing)(?:\/|$)/i,
  },
  {
    name: "billing",
    scopePattern: /^\w+\((?:[^)]*\b)?(?:billing|stripe|invoice|subscription|checkout|monetization|entitlements?|plans?)\b[^)]*\):/i,
    textPattern: /\b(?:billing|stripe|invoice(?:s)?|subscription(?:s)?|checkout|paywall|plan\s+upgrade|seat\s+limit|quota\s+billing|metered\s+usage|pricing\s+tier)\b/i,
    filePattern: /(?:^|\/)(?:billing|stripe|invoices?|subscriptions?|checkout)(?:\/|$)/i,
  },
  {
    name: "cloud",
    scopePattern: /^\w+\((?:[^)]*\b)?(?:cloud|saas|hosted|cloud-node|cloud-deploy|multi-tenant|upsell)\b[^)]*\):/i,
    textPattern: /\b(?:cloud\s+(?:billing|hosting|deploy|node|upsell|promo|signup|region|console|control\s+plane)|hosted\s+(?:workspace|tier|plan|signup)|saas|multi-tenant)\b/i,
    filePattern: /(?:^|\/)(?:apps\/cloud|cloud-billing|cloud-deploy|packages\/cloud)(?:\/|$)/i,
  },
];

const PRIORITY_BONUS_PER_EXTRA_CATEGORY = 15;
const CATEGORY_ORDER = new Map(CATEGORY_RULES.map((rule, index) => [rule.name, index]));

export function normalizeSubject(subject) {
  return String(subject ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeCommit(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sha = String(raw.sha ?? "").trim();
  const message = String(raw.commit?.message ?? raw.message ?? "").trim();
  const [firstLine = "", ...rest] = message.split(/\r?\n/);
  const subject = firstLine.trim();
  if (!sha || !subject) return null;

  const files = Array.isArray(raw.files)
    ? raw.files
        .map((entry) => (typeof entry === "string" ? entry : entry?.filename))
        .filter((value) => typeof value === "string" && value.length > 0)
    : [];

  return {
    sha,
    short_sha: sha.slice(0, 7),
    subject,
    body: rest.join("\n").trim(),
    author: String(raw.author?.login ?? raw.commit?.author?.name ?? raw.author ?? "").trim(),
    date: String(raw.commit?.author?.date ?? raw.date ?? "").trim(),
    url: String(raw.html_url ?? raw.url ?? "").trim(),
    files,
  };
}

function matchesRule(rule, commit) {
  const fullText = commit.body ? `${commit.subject}\n${commit.body}` : commit.subject;
  if (rule.scopePattern?.test(commit.subject)) return true;
  if (rule.textPattern?.test(fullText)) return true;
  if (rule.filePattern && commit.files.some((file) => rule.filePattern.test(file))) return true;
  return false;
}

function isKnownSha(sha, knownShaSet) {
  const lower = sha.toLowerCase();
  if (knownShaSet.has(lower)) return true;
  for (const known of knownShaSet) {
    if (known.length >= 7 && (lower.startsWith(known) || known.startsWith(lower))) {
      return true;
    }
  }
  return false;
}

function priorityFor(primaryCategory, score) {
  if (primaryCategory === "security" || score >= 100) return "P0";
  if (primaryCategory === "bugfix" || primaryCategory === "daemon" || score >= 60) return "P1";
  return "P2";
}

export function classifyCommit(raw, options = {}) {
  const commit = normalizeCommit(raw);
  if (!commit) return null;

  const knownShaSet = options.knownShaSet ?? new Set();
  const knownSubjectSet = options.knownSubjectSet ?? new Set();

  if (isKnownSha(commit.sha, knownShaSet)) {
    return { ...commit, status: "already_ported", reason: "already_ported:sha" };
  }
  if (knownSubjectSet.has(normalizeSubject(commit.subject))) {
    return { ...commit, status: "already_ported", reason: "already_ported:subject" };
  }

  const matchedCategories = CATEGORY_RULES.filter((rule) => matchesRule(rule, commit));
  const hasSecurity = matchedCategories.some((rule) => rule.name === "security");

  const matchedExclusion = EXCLUSION_RULES.find((rule) => matchesRule(rule, commit));
  if (matchedExclusion && !(hasSecurity && matchedExclusion.name !== "storybook")) {
    return { ...commit, status: "excluded", reason: `excluded:${matchedExclusion.name}` };
  }

  if (matchedCategories.length === 0) {
    return { ...commit, status: "skipped", reason: "low_relevance" };
  }

  const primary = matchedCategories[0];
  const score = primary.score + (matchedCategories.length - 1) * PRIORITY_BONUS_PER_EXTRA_CATEGORY;
  const categories = matchedCategories.map((rule) => rule.name);
  const reasons = categories.map((name) => `matched:${name}`);
  if (hasSecurity && matchedExclusion) {
    reasons.push(`retained_over:${matchedExclusion.name}`);
  }

  return {
    sha: commit.sha,
    short_sha: commit.short_sha,
    subject: commit.subject,
    author: commit.author,
    date: commit.date,
    url: commit.url,
    files: commit.files,
    status: "candidate",
    category: primary.name,
    categories,
    priority: priorityFor(primary.name, score),
    score,
    reasons,
  };
}

function compareCandidates(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  const catDiff = (CATEGORY_ORDER.get(a.category) ?? 99) - (CATEGORY_ORDER.get(b.category) ?? 99);
  if (catDiff !== 0) return catDiff;
  const timeA = Date.parse(a.date) || 0;
  const timeB = Date.parse(b.date) || 0;
  if (timeB !== timeA) return timeB - timeA;
  return a.sha.localeCompare(b.sha);
}

export function auditCommits(rawCommits, options = {}) {
  const repo = options.repo ?? DEFAULT_REPO;
  const source = options.source ?? "unknown";
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const knownShaSet = new Set((options.knownShas ?? []).map((sha) => String(sha).trim().toLowerCase()).filter(Boolean));
  const knownSubjectSet = new Set((options.knownSubjects ?? []).map(normalizeSubject).filter(Boolean));

  const seenShas = new Set();
  const candidates = [];
  const filtered = [];
  const byCategory = { security: 0, bugfix: 0, daemon: 0, perf: 0 };

  for (const raw of rawCommits) {
    const result = classifyCommit(raw, { knownShaSet, knownSubjectSet });
    if (!result) continue;
    const dedupeKey = result.sha.toLowerCase();
    if (seenShas.has(dedupeKey)) continue;
    seenShas.add(dedupeKey);

    if (result.status === "candidate") {
      candidates.push(result);
      for (const category of result.categories) {
        if (category in byCategory) byCategory[category] += 1;
      }
    } else {
      filtered.push({
        sha: result.sha,
        short_sha: result.short_sha,
        subject: result.subject,
        status: result.status,
        reason: result.reason,
      });
    }
  }

  candidates.sort(compareCandidates);

  const alreadyPorted = filtered.filter((item) => item.status === "already_ported").length;
  const excluded = filtered.filter((item) => item.status === "excluded").length;
  const skipped = filtered.filter((item) => item.status === "skipped").length;

  return {
    repo,
    source,
    generated_at: generatedAt,
    total_inspected: candidates.length + filtered.length,
    summary: {
      candidates: candidates.length,
      already_ported: alreadyPorted,
      excluded,
      skipped,
      by_category: byCategory,
    },
    candidates,
    filtered,
  };
}

function escapeCell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

export function formatMarkdownReport(report) {
  const { summary, candidates, filtered } = report;
  const lines = [
    `## Upstream Commit Audit: \`${report.repo}\``,
    "",
    `- Source: \`${report.source}\``,
    `- Inspected: **${report.total_inspected}** commit(s)`,
    `- High-value candidates: **${summary.candidates}** (security: ${summary.by_category.security}, bugfix: ${summary.by_category.bugfix}, daemon: ${summary.by_category.daemon}, perf: ${summary.by_category.perf})`,
    `- Filtered out: ${summary.already_ported} already ported, ${summary.excluded} excluded (cloud/billing/marketing/storybook), ${summary.skipped} low relevance`,
    "- Read-only report: no git remotes modified or pushed.",
    "",
  ];

  if (candidates.length === 0) {
    lines.push("No high-value port candidates found.");
  } else {
    lines.push("### Candidates for Management AI Evaluation", "");
    lines.push("| Priority | Score | Categories | SHA | Subject | Date |");
    lines.push("| --- | ---: | --- | --- | --- | --- |");
    for (const item of candidates) {
      const shaLabel = item.url ? `[\`${item.short_sha}\`](${item.url})` : `\`${item.short_sha}\``;
      const dateLabel = item.date ? item.date.slice(0, 10) : "-";
      lines.push(
        `| ${item.priority} | ${item.score} | ${item.categories.join(", ")} | ${shaLabel} | ${escapeCell(item.subject)} | ${dateLabel} |`,
      );
    }
  }

  if (filtered.length > 0) {
    const counts = new Map();
    for (const item of filtered) {
      counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    }
    const breakdown = [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, count]) => `\`${reason}\`: ${count}`)
      .join(", ");
    lines.push("", "### Filtered Summary", "", `- ${breakdown}`);
  }

  return `${lines.join("\n")}\n`;
}

export function parseCommitsPayload(text) {
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.commits)) return parsed.commits;
  throw new Error("Commits JSON must be an array or an object with a commits array");
}

function readLocalGitHistory(cwd = process.cwd()) {
  try {
    const output = execFileSync("git", ["log", "-n", "500", "--format=%H%x00%s"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const knownShas = [];
    const knownSubjects = [];
    for (const line of output.split(/\r?\n/)) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      knownShas.push(line.slice(0, sep));
      knownSubjects.push(line.slice(sep + 1));
    }
    return { knownShas, knownSubjects };
  } catch {
    return { knownShas: [], knownSubjects: [] };
  }
}

async function fetchGitHubCommits({ repo, limit, fetchImpl = fetch, env = process.env }) {
  const url = `https://api.github.com/repos/${repo}/commits?per_page=${limit}`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "AgentRelayDock-Upstream-Audit",
  };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    throw new Error(`GitHub API returned HTTP ${response.status} for ${repo}`);
  }
  const payload = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error(`Unexpected GitHub API response for ${repo}: expected an array`);
  }
  return payload;
}

function readFlagValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

export function parseArgs(argv) {
  const repo = readFlagValue(argv, "--repo") ?? DEFAULT_REPO;
  if (!REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid --repo value: ${repo} (expected owner/repo)`);
  }

  const limitRaw = readFlagValue(argv, "--limit");
  const limit = limitRaw === undefined ? DEFAULT_LIMIT : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`Invalid --limit value: ${limitRaw} (expected integer 1..${MAX_LIMIT})`);
  }

  const commitsFile = readFlagValue(argv, "--commits-file");
  const knownShasRaw = readFlagValue(argv, "--known-shas");
  const knownShas = knownShasRaw
    ? knownShasRaw.split(",").map((value) => value.trim()).filter(Boolean)
    : [];

  return {
    repo,
    limit,
    commitsFile,
    knownShas,
    json: argv.includes("--json"),
    againstGit: argv.includes("--against-git"),
    noGitCheck: argv.includes("--no-git-check"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function usage() {
  return [
    "Usage: node scripts/upstream-audit.mjs [options]",
    "",
    "Options:",
    "  --commits-file <path>  Read commits from a local JSON file (offline mode)",
    "  --repo <owner/repo>    GitHub repo to inspect (default: multica-ai/multica)",
    "  --limit <1..100>       Max commits to inspect from GitHub API (default: 30)",
    "  --known-shas <a,b>     Comma-separated SHAs already ported locally",
    "  --against-git          Filter commits matching local git log (enabled automatically in live mode)",
    "  --no-git-check         Skip local git log matching in live mode",
    "  --json                 Emit JSON instead of Markdown",
    "  --help                 Show this help text",
    "",
  ].join("\n");
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }

  if (args.help) {
    process.stdout.write(usage());
    return 0;
  }

  let commits;
  let source;
  try {
    if (args.commitsFile) {
      commits = parseCommitsPayload(readFileSync(args.commitsFile, "utf8"));
      source = `file:${args.commitsFile}`;
    } else {
      commits = await fetchGitHubCommits({ repo: args.repo, limit: args.limit });
      source = `github:${args.repo}`;
    }
  } catch (error) {
    console.error(`Upstream audit failed: ${error.message}`);
    return 1;
  }

  const shouldCheckGit = args.againstGit || (!args.commitsFile && !args.noGitCheck);
  const gitHistory = shouldCheckGit ? readLocalGitHistory() : { knownShas: [], knownSubjects: [] };

  const report = auditCommits(commits, {
    repo: args.repo,
    source,
    knownShas: [...args.knownShas, ...gitHistory.knownShas],
    knownSubjects: gitHistory.knownSubjects,
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatMarkdownReport(report));
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
