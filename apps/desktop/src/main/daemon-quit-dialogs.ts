import type { MessageBoxOptions } from "electron";
import { type DialogLocale, resolveDialogLocale } from "./dialog-locale";

interface QuitLabels {
  title: string;
  activeRuns: (count: number) => string;
  unknownRuns: string;
  interruptRuns: string;
  interruptUnknownRuns: string;
  cancel: string;
  stopAndQuit: string;
  failureTitle: string;
  daemonStopped: string;
  shutdownUnknown: string;
  cancelAfterStop: string;
  cancelUnconfirmed: string;
  cancelQuit: string;
  ignoreAndQuit: string;
}

const labels: Record<DialogLocale, QuitLabels> = {
  en: {
    title: "Quit Multica",
    activeRuns: (count) => `${count} ${count === 1 ? "run is" : "runs are"} active on this device.`,
    unknownRuns: "Could not confirm whether any runs are active on this device.",
    interruptRuns: "Stopping the daemon now will interrupt active runs.",
    interruptUnknownRuns: "Stopping the daemon may interrupt runs on this device.",
    cancel: "Cancel",
    stopAndQuit: "Stop now and quit",
    failureTitle: "Could not confirm shutdown",
    daemonStopped: "The daemon has stopped, but its runs could not be confirmed to have exited.",
    shutdownUnknown: "Could not confirm whether the daemon and its runs have stopped.",
    cancelAfterStop: "If you cancel, Multica stays open and the daemon remains stopped. Background runs may continue.",
    cancelUnconfirmed: "If you cancel, Multica stays open with automatic daemon restart disabled. Background runs may continue.",
    cancelQuit: "Cancel quit",
    ignoreAndQuit: "Ignore and quit",
  },
  "zh-Hans": {
    title: "退出 Multica",
    activeRuns: (count) => `此设备上有 ${count} 次运行尚未结束。`,
    unknownRuns: "无法确认此设备上是否有运行正在进行。",
    interruptRuns: "立即停止守护进程会中断这些运行。",
    interruptUnknownRuns: "停止守护进程可能中断此设备上的运行。",
    cancel: "取消",
    stopAndQuit: "立即停止并退出",
    failureTitle: "无法确认停止完成",
    daemonStopped: "守护进程已停止，但无法确认其运行进程是否已全部退出。",
    shutdownUnknown: "无法确认守护进程及其运行是否已全部停止。",
    cancelAfterStop: "取消后 Multica 会保持打开，守护进程保持停止。后台运行可能继续执行。",
    cancelUnconfirmed: "取消后 Multica 会保持打开，守护进程不会自动重启。后台运行可能继续执行。",
    cancelQuit: "取消退出",
    ignoreAndQuit: "忽略并退出",
  },
};

export function quitConfirmationOptions(
  preferredLanguage: string,
  activeRuns: number | null,
): MessageBoxOptions {
  const copy = labels[resolveDialogLocale(preferredLanguage)];
  return {
    type: "warning",
    title: copy.title,
    message: activeRuns === null ? copy.unknownRuns : copy.activeRuns(activeRuns),
    detail: activeRuns === null ? copy.interruptUnknownRuns : copy.interruptRuns,
    buttons: [copy.cancel, copy.stopAndQuit],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function quitFailureOptions(
  preferredLanguage: string,
  daemonStopped: boolean,
): MessageBoxOptions {
  const copy = labels[resolveDialogLocale(preferredLanguage)];
  return {
    type: "warning",
    title: copy.failureTitle,
    message: daemonStopped ? copy.daemonStopped : copy.shutdownUnknown,
    detail: daemonStopped ? copy.cancelAfterStop : copy.cancelUnconfirmed,
    buttons: [copy.cancelQuit, copy.ignoreAndQuit],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}
