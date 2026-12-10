import type { LocalDirectoryResourceRef } from "@multica/core/types";
import type { RuntimeMachine } from "../../runtimes/components/runtime-machines";

/**
 * Last path segment, tolerant of trailing separators and both slash styles.
 *
 * `"/"` and `"C:\\"` are directory roots with no name of their own, so they are
 * returned unchanged instead of collapsing to an empty label.
 */
export function derivePathBasename(path: string): string {
  const trimmed = path.trim();
  const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
  if (!withoutTrailing || /^[A-Za-z]:$/.test(withoutTrailing)) return trimmed;
  const separator = Math.max(
    withoutTrailing.lastIndexOf("/"),
    withoutTrailing.lastIndexOf("\\"),
  );
  return separator >= 0 ? withoutTrailing.slice(separator + 1) : withoutTrailing;
}

/**
 * Whether the value is an absolute path as the server accepts it: a POSIX
 * absolute path, a Windows drive path, or a UNC share (`\\host\share`). Web
 * users type this by hand because the browser cannot open the desktop
 * directory picker.
 *
 * The UNC check mirrors `isAbsoluteLocalPath` in
 * `server/internal/handler/project_resource.go`; it additionally requires
 * something after the `\\` prefix so a bare pair of backslashes is not treated
 * as a share.
 */
export function isAbsolutePathInput(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    (trimmed.startsWith("\\\\") && trimmed.length > 2)
  );
}

/** A machine can host a folder only when it has a daemon to bind the path to. */
export function isMachineOnline(machine: RuntimeMachine): boolean {
  return machine.health === "online";
}

/**
 * Machines that can host a local_directory resource, online ones first.
 *
 * Runtimes from every workspace member are listed, and cloud runtimes have no
 * daemon_id; only rows with a daemon can carry a local path.
 */
export function localDirectoryMachines(
  machines: readonly RuntimeMachine[],
): RuntimeMachine[] {
  return machines
    .filter((machine) => machine.daemonId !== null)
    .sort((a, b) => {
      if (isMachineOnline(a) !== isMachineOnline(b)) {
        return isMachineOnline(a) ? -1 : 1;
      }
      return a.title.localeCompare(b.title);
    });
}

/**
 * The subset of machines that can still take a folder on this project. The
 * server allows one folder per machine, so a machine already listed in
 * `refs` is not offered again.
 */
export function attachableLocalDirectoryMachines(
  machines: readonly RuntimeMachine[],
  refs: readonly Pick<LocalDirectoryResourceRef, "daemon_id">[],
): RuntimeMachine[] {
  const attached = new Set(refs.map((ref) => ref.daemon_id));
  return localDirectoryMachines(machines).filter(
    (machine) => !attached.has(machine.daemonId!),
  );
}

/**
 * The machine a form should start on: the caller's current choice while it is
 * still available, otherwise the first online machine, otherwise the first
 * machine at all. Returns null only when nothing can host a folder.
 */
export function selectMachineDaemonId(
  machines: readonly RuntimeMachine[],
  preferred: string | null = null,
): string | null {
  if (preferred && machines.some((machine) => machine.daemonId === preferred)) {
    return preferred;
  }
  return (
    machines.find(isMachineOnline)?.daemonId ??
    machines[0]?.daemonId ??
    null
  );
}
