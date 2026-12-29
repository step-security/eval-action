import * as core from "@actions/core";
import { exec } from "@actions/exec";
import { which } from "@actions/io";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants, statSync } from "node:fs";
import {
  access,
  glob,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline";
import parseWindowsPaths from "string-argv";
import { split } from "shlex";
import { z } from "zod";

import type { Params } from "./main";

const defaultBtVersion = "0.36.0";

const comparison = z.object({
  name: z.string(),
  diff: z.number().nullish(),
  improvements: z.number().optional(),
  regressions: z.number().optional(),
});
const summarySchema = z.object({
  projectName: z.string(),
  experimentName: z.string(),
  experimentUrl: z.string().nullish(),
  scores: z.record(z.string(), comparison.extend({ score: z.number() })),
  metrics: z
    .record(
      z.string(),
      comparison.extend({ metric: z.number(), unit: z.string() }),
    )
    .nullish(),
});
export type ExperimentSummary = z.infer<typeof summarySchema>;

<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
function snakeToCamelCase(str: string) {
  return str.replace(/([-_][a-z])/g, (group) => group.charAt(1).toUpperCase());
}

const summaryKeyMap: Record<string, string> = {
  ProjectName: "projectName",
  ExperimentName: "experimentName",
  ProjectID: "projectId",
  projectID: "projectId",
  ExperimentID: "experimentId",
  experimentID: "experimentId",
  ProjectURL: "projectUrl",
  projectURL: "projectUrl",
  ExperimentURL: "experimentUrl",
  experimentURL: "experimentUrl",
  ComparisonExperimentName: "comparisonExperimentName",
  Scores: "scores",
  Metrics: "metrics",
  EvaluatorName: "evaluatorName",
  Errors: "errors",
};

function normalizeSummaryKeys(value: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      summaryKeyMap[key] ?? snakeToCamelCase(key),
      entry,
    ]),
  );
}

function parseSummaryLine(line: string) {
  try {
    const parsedLine = JSON.parse(line) as unknown;
    if (parsedLine === null || typeof parsedLine !== "object" || Array.isArray(parsedLine)) {
      core.info(line);
      return [];
    }

    // TODO: This is hacky and we should be parsing what comes off the wire.
    // The JS/Python CLI emits snake_case JSONL while the Go SDK's
    // ExperimentSummary marshals top-level fields as PascalCase.
    const summary = normalizeSummaryKeys(parsedLine as Record<string, unknown>);
    if (
      ("errors" in summary && "evaluatorName" in summary) ||
      ("experimentName" in summary && ("scores" in summary || "metrics" in summary))
    ) {
      return [summary as unknown as ExperimentSummary];
=======
export async function evalPaths({
  root,
  paths,
  runtime,
}: Pick<Params, "root" | "paths" | "runtime">) {
  const files = new Set<string>();
  const inputs =
    process.platform === "win32"
      ? parseWindowsPaths(paths || ".")
      : split(paths || ".");
  const matches = new Set<string>();
  for (const input of inputs) {
    const absolute = path.resolve(root, input);
    if (statSync(absolute, { throwIfNoEntry: false })) {
      matches.add(absolute);
      continue;
    }
    let matched = false;
    for await (const entry of glob(input, { cwd: root })) {
      matches.add(path.resolve(root, entry));
      matched = true;
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
    }
    if (!matched) throw new Error(`No paths matched ${input}`);
  }
  for (const absolute of matches) {
    if (
      runtime === "go" ||
      !statSync(absolute, { throwIfNoEntry: false })?.isDirectory()
    ) {
      files.add(absolute);
      continue;
    }
    // Pass only eval files for the selected runtime to the CLI.
    const patterns =
      runtime === "node"
        ? ["**/*.eval.{js,jsx,ts,tsx,cjs,mjs}"]
        : ["**/*.eval.py", "**/eval_*.py", "**/*_eval.py"];
    for await (const file of glob(patterns, {
      cwd: absolute,
      exclude: [
        "**/{node_modules,.venv,venv,site-packages,dist-packages,__pycache__,vendor,.git}/**",
      ],
    })) {
      files.add(path.join(absolute, file));
    }
  }
  if (!files.size)
    throw new Error(`No ${runtime} evals found in ${paths || "."}`);
  return [...files];
}

<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
async function runCommand(
  command: string,
  options: { env: Record<string, string | undefined>; cwd: string },
  onSummary: OnSummaryFn,
) {
  core.info(`> $ ${command}`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, ...options });
    let stdoutBuffer = "";

    const handleStdoutLine = (line: string) => {
      const trimmedLine = line.trim();
      if (trimmedLine.length === 0) {
        return;
      }
      const summaries = parseSummaryLine(trimmedLine);
      if (summaries.length > 0) {
        onSummary(summaries);
      }
    };

    child.stdout?.on("data", (data: Buffer) => {
      stdoutBuffer += data.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      lines.forEach(handleStdoutLine);
    });

    child.stderr?.on("data", (data: Buffer) => {
      core.info(data.toString()); // Outputs the stderr of the command
    });

    child.on("close", (code) => {
      if (stdoutBuffer.length > 0) {
        handleStdoutLine(stdoutBuffer);
        stdoutBuffer = "";
      }

      if (code === 0) {
        resolve(null);
      } else {
        reject(new Error(`Command failed with exit code ${code}`));
      }
    });
  });
}

export async function runEval(args: Params, onSummary: OnSummaryFn) {
  const { api_key, root, paths, terminate_on_failure } = args;

  // Register the API key so it is masked in any log output.
  core.setSecret(api_key);

  // Scope credentials to the eval subprocess instead of exporting them with
  // core.exportVariable, which writes to $GITHUB_ENV and would leak the
  // secrets to every subsequent step in the job.
  const env: Record<string, string | undefined> = {
    ...process.env,
    BRAINTRUST_API_KEY: api_key,
  };

  if (!env.OPENAI_API_KEY) {
    env.OPENAI_API_KEY = api_key;
  }

  if (args.use_proxy) {
    env.OPENAI_BASE_URL = "https://braintrustproxy.com/v1";
  }

  // Run evals from the requested directory by setting the subprocess cwd,
  // without mutating this process's working directory.
  const cwd = path.resolve(root);

  const terminateFlag = terminate_on_failure ? "--terminate-on-failure" : "";

  const command = (() => {
    switch (args.runtime.toLowerCase().trim()) {
      case "node": {
        const baseCommand = (() => {
          switch (args.package_manager) {
            case "":
            case "npm":
              return "npx braintrust";
            case "pnpm":
              return "pnpm dlx braintrust";
            default:
              throw new Error(`Unsupported package manager: ${args.package_manager}`);
          }
        })();
        return `${baseCommand} eval --jsonl ${terminateFlag} ${paths}`;
      }
      case "python": {
        const baseCommand = (() => {
          switch ((args.package_manager || "").toLowerCase().trim()) {
            case "":
            case "pip":
              return `braintrust`;
            case "uv":
              return `uv run braintrust`;
            default:
              throw new Error(`Unsupported package manager: ${args.package_manager}`);
          }
        })();
        return `${baseCommand} eval --jsonl ${terminateFlag} ${paths}`;
      }
      case "go":
        switch ((args.package_manager || "").toLowerCase().trim()) {
          case "":
          case "go":
            if (terminate_on_failure) {
              core.info("Ignoring terminate_on_failure for Go evals");
            }
            return `go run ${paths}`;
          default:
            throw new Error(`Unsupported package manager: ${args.package_manager}`);
        }
      default:
        throw new Error(`Unsupported runtime: ${args.runtime}`);
=======
export function readSummaries(
  input: Readable,
  onSummary: (summary: ExperimentSummary) => void,
) {
  createInterface({ input }).on("line", line => {
    if (line.trimStart().startsWith("{")) {
      try {
        const summary = summarySchema.safeParse(JSON.parse(line));
        if (summary.success) {
          onSummary(summary.data);
          return;
        }
      } catch {
        // Eval code can also print arbitrary text to stdout.
      }
    }
    core.info(line);
  });
}

async function validateBtPath(btPath: string) {
  if (!path.isAbsolute(btPath)) {
    throw new Error(
      `bt_path must be an absolute path to a bt executable. Received ${JSON.stringify(btPath)}.`,
    );
  }
  try {
    if (!(await stat(btPath)).isFile()) {
      throw new Error("Expected a regular file.");
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
    }
    await access(btPath, constants.X_OK);
  } catch (error) {
    throw new Error(
      `Invalid bt_path ${JSON.stringify(btPath)}. Supply the path to an executable bt file on this runner. ${error}`,
      { cause: error },
    );
  }
}

<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
  await runCommand(command, { env, cwd }, onSummary);
=======
export async function runEval(
  args: Params,
  onSummary: (summary: ExperimentSummary) => void,
) {
  const btPath = args.bt_path;
  if (btPath) await validateBtPath(btPath);
  const root = await realpath(args.root);
  const files = await evalPaths({ ...args, root });
  let cliDir: string | undefined;
  try {
    const language = args.runtime === "node" ? "js" : args.runtime;
    const argv = ["eval", "--language", language, "--jsonl", "--no-input"];
    if (args.terminate_on_failure) argv.push("--terminate-on-failure");
    argv.push(...files);

    if (!btPath) {
      const cliPackage = `@braintrust/bt@${args.bt_version || defaultBtVersion}`;
      // Install outside the checkout so the project's SDK cannot shadow bt.
      cliDir = await mkdtemp(
        path.join(process.env.RUNNER_TEMP || tmpdir(), "braintrust-bt-"),
      );
      await writeFile(path.join(cliDir, "package.json"), '{"private":true}');
      if (args.package_manager === "pnpm") {
        await exec("pnpm", ["add", "--ignore-workspace", cliPackage], {
          cwd: cliDir,
        });
      } else {
        await exec("npm", ["install", "--no-audit", "--no-fund", cliPackage], {
          cwd: cliDir,
        });
      }
      argv.unshift(path.join(cliDir, "node_modules/@braintrust/bt/bin/bt"));
    }

    const executable = btPath || process.execPath;
    const uv = args.package_manager === "uv";
    core.exportVariable("BRAINTRUST_API_KEY", args.api_key);
    if (!process.env.OPENAI_API_KEY)
      core.exportVariable("OPENAI_API_KEY", args.api_key);
    if (args.use_proxy)
      core.exportVariable("OPENAI_BASE_URL", "https://braintrustproxy.com/v1");
    const env = { ...process.env };
    // A pip workflow can select Python through PATH without activating a venv.
    if (
      args.runtime === "python" &&
      !uv &&
      !env.VIRTUAL_ENV &&
      !env.BRAINTRUST_EVAL_PYTHON
    ) {
      env.BRAINTRUST_EVAL_PYTHON =
        (await which("python")) || (await which("python3"));
    }
    core.info(`Running bt eval for ${files.length} ${language} path(s)`);
    const child = spawn(
      uv ? "uv" : executable,
      uv ? ["run", "--", executable, ...argv] : argv,
      {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    readSummaries(child.stdout, onSummary);
    createInterface({ input: child.stderr }).on("line", line =>
      core.info(line),
    );
    const [code, signal] = await once(child, "close").catch((error: Error) => {
      if (!btPath) throw error;
      const launcher = uv ? " with uv" : "";
      const checks = uv ? "uv is on PATH and " : "";
      throw new Error(
        `Could not launch bt_path ${JSON.stringify(btPath)}${launcher}. Check that ${checks}bt can run on this runner. ${error.message}`,
        { cause: error },
      );
    });
    if (code !== 0) {
      const details = btPath
        ? ` for bt_path ${JSON.stringify(btPath)}. See the workflow logs for details.`
        : "";
      throw new Error(
        `bt eval failed (${signal ?? `exit code ${code}`})${details}`,
      );
    }
  } finally {
    if (cliDir) await rm(cliDir, { recursive: true, force: true });
  }
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
}
