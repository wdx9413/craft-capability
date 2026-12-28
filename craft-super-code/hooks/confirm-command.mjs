import { spawnSync } from "node:child_process";

// The prompt is stdin data, never executable script, shell input or a process argument.
export const dialogScript = `
ObjC.import("Foundation");
const app = Application.currentApplication();
app.includeStandardAdditions = true;
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const message = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
const answer = app.displayDialog(message, {
  withTitle: "Craft · 仅确认当前命令", buttons: ["取消", "仅允许本次"],
  defaultButton: "取消", cancelButton: "取消", givingUpAfter: 45
});
(!answer.gaveUp && answer.buttonReturned === "仅允许本次") ? "approved" : "cancelled";
`;

export function confirmCommand({ cwd, command, reason }, platform = process.platform, run = spawnSync) {
  if (platform !== "darwin") return false;
  try {
    const message = [reason, "工作目录 " + cwd, "命令 " + command].join("\n\n");
    // Do not offer approval for truncated or visually ambiguous commands.
    if (message.length > 800 || /[\p{Cc}\p{Cf}]/u.test(command + cwd)) return false;
    const result = run("/usr/bin/osascript", ["-l", "JavaScript", "-e", dialogScript], {
      input: message, encoding: "utf8", timeout: 48000, killSignal: "SIGKILL",
    });
    return result.status === 0 && result.stdout.trim() === "approved";
  } catch {
    return false;
  }
}
