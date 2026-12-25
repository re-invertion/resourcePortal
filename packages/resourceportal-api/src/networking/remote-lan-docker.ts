import { spawn } from "node:child_process";

export type RemoteLanDockerOptions = {
  label: string;
  context?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
};

/** Async Docker command with bounded output, SIGTERM -> SIGKILL and guaranteed settlement. */
export function runRemoteLanDocker(
  args: string[],
  options: RemoteLanDockerOptions,
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxOutputBytes = options.maxOutputBytes ?? 2_000_000;
  const killGraceMs = options.killGraceMs ?? 1_000;
  return new Promise((resolve, reject) => {
    const child = spawn("docker",
      options.context ? ["--context", options.context, ...args] : args,
      { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", settled = false, stopping = false, outputBytes = 0;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      if (error) reject(error); else resolve(stdout.trim());
    };
    const stop = (reason: string) => {
      if (settled) return;
      stderr += (stderr ? "\n" : "") + reason;
      if (stopping) return;
      stopping = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => { child.kill("SIGKILL"); }, killGraceMs);
      hardTimer = setTimeout(() => {
        finish(new Error(options.label + ": " +
          (stderr.trim() || "docker command did not terminate")));
      }, killGraceMs + 1_000);
    };
    const timeoutTimer = setTimeout(() => stop("docker command timed out"), timeoutMs);
    const collect = (target: "stdout" | "stderr") => (chunk: Buffer) => {
      if (settled || stopping) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        stop("docker output limit exceeded");
        return;
      }
      if (target === "stdout") stdout += chunk.toString();
      else stderr += chunk.toString();
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.on("error", error => finish(new Error(options.label + ": " + error.message)));
    child.on("close", (code, signal) => {
      if (settled) return;
      if (stopping || code !== 0) {
        finish(new Error(options.label + ": " +
          (stderr.trim() || (signal ? "signal " + signal : String(code)))));
      } else finish();
    });
  });
}
