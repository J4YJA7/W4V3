import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cliPath = join(projectRoot, "node_modules", "@tauri-apps", "cli", "tauri.js");
const defaultTargetDir = process.env.GITHUB_ACTIONS === "true"
  ? join(projectRoot, "src-tauri", "target")
  : join(homedir(), "Library", "Caches", "com.jj.welcomejj", "cargo-target");
const env = {
  ...process.env,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || defaultTargetDir
};
const child = spawn(process.execPath, [cliPath, ...process.argv.slice(2)], {
  cwd: projectRoot,
  env,
  stdio: "inherit"
});

child.on("error", (error) => {
  console.error("Could not start the Tauri CLI.", error);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`The Tauri CLI exited after signal ${signal}.`);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
