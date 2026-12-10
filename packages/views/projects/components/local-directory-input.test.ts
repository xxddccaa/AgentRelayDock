// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { RuntimeMachine } from "../../runtimes/components/runtime-machines";
import {
  attachableLocalDirectoryMachines,
  derivePathBasename,
  isAbsolutePathInput,
  isMachineOnline,
  localDirectoryMachines,
  selectMachineDaemonId,
} from "./local-directory-input";

function machine(overrides: Partial<RuntimeMachine>): RuntimeMachine {
  return {
    id: "machine",
    daemonId: null,
    title: "Machine",
    subtitle: null,
    deviceSummary: null,
    deviceInfo: null,
    cliVersion: null,
    launchedBy: null,
    mode: "local",
    section: "remote",
    isCurrent: false,
    health: "offline",
    runtimes: [],
    onlineCount: 0,
    issueCount: 0,
    runningCount: 0,
    queuedCount: 0,
    providerNames: [],
    lastSeenAt: null,
    ...overrides,
  };
}

describe("isAbsolutePathInput", () => {
  it.each<[string, string, boolean]>([
    ["POSIX path", "/path/to/repo", true],
    ["POSIX root", "/", true],
    ["Windows drive with backslash", "C:\\repo", true],
    ["Windows drive with slash", "C:/repo", true],
    ["UNC share", "\\\\server\\share\\repo", true],
    ["UNC host only", "\\\\server", true],
    ["relative path", "foo/bar", false],
    ["bare backslash pair", "\\\\", false],
    ["empty", "", false],
    ["whitespace", "   ", false],
  ])("treats %s as %j", (_label, value, expected) => {
    expect(isAbsolutePathInput(value)).toBe(expected);
  });
});

describe("derivePathBasename", () => {
  it.each<[string, string]>([
    ["/path/to/repo", "repo"],
    ["/path/to/repo/", "repo"],
    ["/path/to/repo///", "repo"],
    ["/", "/"],
    ["C:\\repo", "repo"],
    ["C:\\repo\\", "repo"],
    ["C:/repo", "repo"],
    ["\\\\server\\share\\repo", "repo"],
    ["\\\\server\\share", "share"],
    ["", ""],
    ["   ", ""],
  ])("maps %j to %j", (value, expected) => {
    expect(derivePathBasename(value)).toBe(expected);
  });
});

describe("machine availability helpers", () => {
  const offline = machine({ daemonId: "d-offline", title: "Zulu", health: "offline" });
  const onlineB = machine({ daemonId: "d-online-b", title: "Bravo", health: "online" });
  const onlineA = machine({ daemonId: "d-online-a", title: "Alpha", health: "online" });
  const noDaemon = machine({ daemonId: null, title: "Cloud", health: "online" });

  it("drops machines without a daemon and orders online machines first", () => {
    expect(
      localDirectoryMachines([offline, noDaemon, onlineB, onlineA]).map(
        (m) => m.daemonId,
      ),
    ).toEqual(["d-online-a", "d-online-b", "d-offline"]);
  });

  it("excludes machines that already have a folder on the project", () => {
    expect(
      attachableLocalDirectoryMachines([onlineA, onlineB, offline], [
        { daemon_id: "d-online-a" },
      ]).map((m) => m.daemonId),
    ).toEqual(["d-online-b", "d-offline"]);
  });

  it("prefers the caller's choice while it is still available", () => {
    expect(selectMachineDaemonId([onlineA, onlineB], "d-online-b")).toBe(
      "d-online-b",
    );
  });

  it("falls back to the first online machine, then the first machine", () => {
    expect(selectMachineDaemonId([offline, onlineB])).toBe("d-online-b");
    expect(selectMachineDaemonId([offline])).toBe("d-offline");
    expect(selectMachineDaemonId([])).toBeNull();
  });

  it("treats only health=online as online", () => {
    expect(isMachineOnline(onlineA)).toBe(true);
    expect(isMachineOnline(machine({ health: "recently_lost" }))).toBe(false);
  });
});
