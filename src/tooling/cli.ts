import { OkmError } from "../contracts/error.js";
import { envelope, errorBody, serializeEnvelope, terseStderr } from "./cli/envelope.js";
import { argvHasJson } from "./cli/parse.js";
import { invoke } from "./cli/invoke.js";
import { tagOutcome } from "./cli/outcome.js";
import { writeErr } from "./cli/output.js";
import { readPackageVersion } from "./cli/version.js";
import { nodeStartupMessage } from "./node-version.js";

const nodeProblem = nodeStartupMessage(process.version, process.versions.bun !== undefined);
// `okm … 2>&1 | head` closes stderr. A later write raises EPIPE. Exit instead
// of letting that error become an uncaught exception that writes stderr again.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: unknown) => {
    if (!closedPipe(error)) throw error;
    process.exit(typeof process.exitCode === "number" ? process.exitCode : 1);
  });
}
if (process.stdin.isTTY !== true) {
  process.stdin.pause();
  const stdin = process.stdin as { unref?: () => void };
  if (typeof stdin.unref === "function") stdin.unref();
}
if (nodeProblem !== undefined) {
  const error = tagOutcome(new OkmError("invalid", nodeProblem.trimEnd()), "usage");
  const json = argvHasJson(process.argv.slice(2));
  if (json) {
    process.stdout.write(
      serializeEnvelope(
        envelope({
          command: null,
          okmVersion: safeVersion(),
          exit: 2,
          data: {},
          errors: [errorBody(error)],
        }),
      ),
    );
    const line = terseStderr(error, process.stderr.isTTY === true);
    if (line.length > 0) writeErr(line);
  } else {
    writeErr(nodeProblem);
  }
  process.exitCode = 2;
} else {
  await invoke(process.argv.slice(2));
}

function closedPipe(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED";
}

function safeVersion(): string {
  try {
    return readPackageVersion();
  } catch {
    return "";
  }
}
