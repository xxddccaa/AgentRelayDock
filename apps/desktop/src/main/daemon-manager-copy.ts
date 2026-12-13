import { resolveDialogLocale, type DialogLocale } from "./dialog-locale";

export interface DaemonErrorCopy {
  updateInProgress: string;
  appQuitting: string;
  cliNotInstalled: string;
  waitingServiceAddress: string;
  recoverySuperseded: string;
  logFileNotFound: string;
  cliNotAvailable: string;
  couldNotStopDaemon: string;
  failedToRestartDaemon: string;
}

const DAEMON_ERROR_COPY: Record<DialogLocale, DaemonErrorCopy> = {
  en: {
    updateInProgress: "An update is being installed. Try again shortly.",
    appQuitting: "Application is quitting.",
    cliNotInstalled: "Multica CLI is not installed.",
    waitingServiceAddress: "Waiting for the service address.",
    recoverySuperseded: "Daemon recovery was superseded.",
    logFileNotFound: "Log file not found yet.",
    cliNotAvailable: "Multica CLI is not available.",
    couldNotStopDaemon: "Could not stop the daemon.",
    failedToRestartDaemon: "Failed to restart daemon.",
  },
  "zh-Hans": {
    updateInProgress: "正在安装更新，请稍后再试。",
    appQuitting: "应用正在退出。",
    cliNotInstalled: "尚未安装 Multica CLI。",
    waitingServiceAddress: "正在等待服务地址。",
    recoverySuperseded: "守护进程恢复已被新操作取代。",
    logFileNotFound: "尚未找到日志文件。",
    cliNotAvailable: "Multica CLI 当前不可用。",
    couldNotStopDaemon: "无法停止守护进程。",
    failedToRestartDaemon: "无法重启守护进程。",
  },
};

export function getDaemonErrorCopy(preferredLanguage: string): DaemonErrorCopy {
  return DAEMON_ERROR_COPY[resolveDialogLocale(preferredLanguage)];
}
