import * as core from "@actions/core";
import axios, { isAxiosError } from "axios";
import fs from "fs";

import {
  getEvaluatedCommit,
  publishArtifact,
  upsertComment,
} from "./pull-request";
import { type ExperimentSummary, runEval } from "./braintrust";
import { formatArtifact, type ReportRow } from "./artifact-report";
import { z } from "zod";

async function validateSubscription() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  let repoPrivate: boolean | undefined;

  if (eventPath && fs.existsSync(eventPath)) {
    const eventData = JSON.parse(fs.readFileSync(eventPath, "utf8"));
    repoPrivate = eventData?.repository?.private;
  }

  const upstream = "braintrustdata/eval-action";
  const action = process.env.GITHUB_ACTION_REPOSITORY;
  const docsUrl = "https://docs.stepsecurity.io/actions/stepsecurity-maintained-actions";

  core.info("");
  core.info("\u001b[1;36mStepSecurity Maintained Action\u001b[0m");
  core.info(`Secure drop-in replacement for ${upstream}`);
  if (repoPrivate === false) core.info("\u001b[32m\u2713 Free for public repositories\u001b[0m");
  core.info(`\u001b[36mLearn more:\u001b[0m ${docsUrl}`);
  core.info("");

  if (repoPrivate === false) return;

  const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
  const body: Record<string, string> = { action: action || "" };
  if (serverUrl !== "https://github.com") body.ghes_server = serverUrl;
  try {
    await axios.post(
      `https://agent.api.stepsecurity.io/v1/github/${process.env.GITHUB_REPOSITORY}/actions/maintained-actions-subscription`,
      body,
      { timeout: 3000 },
    );
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 403) {
      core.error(
        `\u001b[1;31mThis action requires a StepSecurity subscription for private repositories.\u001b[0m`,
      );
      core.error(`\u001b[31mLearn how to enable a subscription: ${docsUrl}\u001b[0m`);
      process.exit(1);
    }
    core.info("Timeout or API not reachable. Continuing to next step.");
  }
}

const nodeManagers = ["npm", "pnpm"];
const pythonManagers = ["pip", "uv"];
const goManagers = ["go"];
const booleanInput = z.stringbool({ truthy: ["true"], falsy: ["false"] });
// An exact semver version, optionally v-prefixed, or latest (no ranges, other
// tags, or npm specs such as git URLs and file paths).
const btVersionPattern =
  /^(?:latest|v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

export function parseReportNames(value: string) {
  return [
    ...new Set(
      value
        .split(/[\n,]/)
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

// The eval command is executed with `shell: true`, so reject shell
// metacharacters in `paths` to prevent command injection. Multiple
// space-separated paths and glob patterns (`*`, `?`, `[ ]`) remain supported.
const SHELL_METACHARACTERS = /[;&|`$(){}<>\\!#\n\r"']/;

const paramsSchema = z
  .strictObject({
    api_key: z.string(),
    root: z.string(),
    paths: z.string().refine((value) => !SHELL_METACHARACTERS.test(value), {
      message: "paths contains disallowed shell metacharacters",
    }),
    runtime: z.enum(["node", "python", "go"]),
    bt_path: z.string().optional(),
    bt_version: z
      .string()
      .regex(
        btVersionPattern,
        "bt_version must be an exact CLI version, such as 0.36.0, or latest",
      )
      .transform(version => version.replace(/^v/, ""))
      .optional(),
    package_manager: z
      .enum(["", ...nodeManagers, ...pythonManagers, ...goManagers])
      .describe("The preferred package manager for the runtime selected")
      .default(""),
    use_proxy: booleanInput,
    terminate_on_failure: booleanInput.default(false),
    fail_on_regression: booleanInput.default(false),
    report_scores: z.string().transform(parseReportNames),
    report_metrics: z.string().transform(parseReportNames),
    comment: booleanInput.default(true),
    pr_artifact: booleanInput.default(false),
  })
  .refine(
    (data) => {
      if (data.package_manager === "") {
        return true;
      }
      if (data.runtime === "node") {
        return nodeManagers.includes(data.package_manager as any);
      }
      if (data.runtime === "python") {
        return pythonManagers.includes(data.package_manager as any);
      }
      if (data.runtime === "go") {
        return goManagers.includes(data.package_manager as any);
      }
      return false;
    },
    {
      message: "Package manager must match the selected runtime",
      path: ["package_manager"], // This will show the error on the package_manager field
    },
  )
  .refine(data => !(data.bt_path && data.bt_version), {
    message: "Set either bt_path or bt_version, not both",
    path: ["bt_version"],
  });
export type Params = z.infer<typeof paramsSchema>;

const TITLE = "## Braintrust eval report\n";

/**
 * The main function for the action.
 * @returns {Promise<void>} Resolves when the action is complete.
 */
async function main(): Promise<void> {
  const args = paramsSchema.safeParse({
    api_key: core.getInput("api_key"),
    root: core.getInput("root"),
    paths: core.getInput("paths"),
    runtime: core.getInput("runtime"),
    bt_path: core.getInput("bt_path") || undefined,
    bt_version: core.getInput("bt_version") || undefined,
    package_manager: core.getInput("package_manager"),
    use_proxy: core.getInput("use_proxy"),
    terminate_on_failure: core.getInput("terminate_on_failure") || undefined,
    fail_on_regression: core.getInput("fail_on_regression") || undefined,
    report_scores: core.getInput("report_scores"),
    report_metrics: core.getInput("report_metrics"),
    comment: core.getInput("comment") || undefined,
    pr_artifact: core.getInput("pr_artifact") || undefined,
  });
  if (!args.success) {
    throw new Error(`Invalid arguments: ${args.error.issues.map((e) => e.message).join("\n")}`);
  }

  const comment: Upsert = args.data.comment ? upsertComment : async () => [];
  // Later updates edit this same comment, so its URL doesn't change.
  const [commentUrl = ""] = await comment(`${TITLE}Evals in progress... ⌛`);
  const summaries: ExperimentSummary[] = [];
  let scoreRegressions = 0;
  try {
<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
    await runEval(args.data, (summaries) => onSummary(summaries, reportFilters));
    await runUpdateComments(true, reportFilters);
  } catch (error) {
    core.error(`Eval command failed: ${error}`);
    await upsertComment(`${TITLE}Evals failed: ${error}`);
    throw error;
=======
    await reportEval(args.data, summaries, comment);
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
  } finally {
    scoreRegressions = setOutputs(summaries, commentUrl);
  }

  if (args.data.fail_on_regression && scoreRegressions > 0) {
    throw new Error(
      `Found ${scoreRegressions} score regression(s). Set fail_on_regression to false to allow regressions.`,
    );
  }
}

type Upsert = typeof upsertComment;

async function reportEval(
  params: Params,
  summaries: ExperimentSummary[],
  upsertComment: Upsert,
) {
  const reportFilters: ReportFilters = {
    scores: params.report_scores,
    metrics: params.report_metrics,
  };
  const tables = () => summaries.map(s => formatSummary(s, reportFilters));
  const evaluatedCommit = params.pr_artifact
    ? await getEvaluatedCommit(params.root)
    : undefined;

  async function publishFinalReport(report: string, failureLogs?: string) {
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        await core.summary.addRaw(report, true).write();
      } catch (error) {
        core.warning(`Job summary could not be written: ${error}`);
      }
    }
    if (params.pr_artifact) {
      try {
        const experiments = summaries.map(summary => ({
          ...summary,
          ...reportRows(summary, reportFilters),
        }));
        const links = await publishArtifact(
          formatArtifact(experiments, evaluatedCommit, failureLogs),
          evaluatedCommit,
        );
        if (links.size) {
          const experimentLinks = formatExperimentLinks(summaries);
          return (pullNumber: number) => {
            const url = links.get(pullNumber);
            if (!url) return report;
            const failure = failureLogs
              ? `Evals failed. See the [workflow logs](${failureLogs}) for details.`
              : "";
            return [
              "## Braintrust evals",
              failure,
              `[View full eval report](${url})`,
              experimentLinks
                ? `**Experiments in Braintrust**\n\n${experimentLinks}`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n");
          };
        }
      } catch (error) {
        core.warning(`PR artifact could not be published: ${error}`);
      }
    }
    return report;
  }

  let update: Promise<void> | undefined;
  async function postLiveResults() {
    let count: number;
    do {
      count = summaries.length;
      try {
        const progress = params.pr_artifact
          ? `Evals in progress. Completed experiments: ${count}.`
          : tables().join("\n\n");
        await upsertComment(TITLE + progress);
      } catch (error) {
        core.warning(`Live comment update failed: ${error}`);
      }
    } while (summaries.length > count);
    update = undefined;
  }
  try {
    await runEval(params, summary => {
      summaries.push(summary);
      core.info(formatSummary(summary, reportFilters));
      update ??= postLiveResults();
    });
  } catch (error) {
    await update;
    const logs = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    const report =
      TITLE +
      [
        `Evals failed. See the [workflow logs](${logs}) for details.`,
        ...tables(),
      ].join("\n\n");
    await upsertComment(await publishFinalReport(report, logs));
    throw error;
  }
  await update;
  const finalReport =
    TITLE + (tables().join("\n\n") || "No experiments to report");
  const finalComment = await publishFinalReport(finalReport);
  try {
    await upsertComment(finalComment);
  } catch (error) {
    core.warning(`Final comment update failed, retrying: ${error}`);
    await upsertComment(finalComment);
  }
}

function formatExperimentLinks(summaries: ExperimentSummary[]) {
  const projectCounts = new Map<string, number>();
  for (const { projectName } of summaries) {
    projectCounts.set(projectName, (projectCounts.get(projectName) ?? 0) + 1);
  }
  return summaries
    .flatMap(({ projectName, experimentName, experimentUrl }) => {
      let url: URL;
      try {
        url = new URL(experimentUrl ?? "");
      } catch {
        return [];
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") return [];
      const name =
        projectName && projectCounts.get(projectName) === 1
          ? projectName
          : [projectName, experimentName].filter(Boolean).join(" · ");
      const label = name
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[\\[\]`*_&<>]/g, "\\$&");
      const href = url.href.replaceAll("<", "%3C").replaceAll(">", "%3E");
      return [`- [${label || "Experiment"}](<${href}>)`];
    })
    .join("\n");
}

/** Sets the step outputs and returns the number of score regressions. */
function setOutputs(summaries: ExperimentSummary[], commentUrl: string) {
  // Count every result, not only the ones the report filters select.
  const total = (results: { regressions?: number }[]) =>
    results.reduce((sum, { regressions }) => sum + (regressions ?? 0), 0);
  const scoreRegressions = total(
    summaries.flatMap(s => Object.values(s.scores)),
  );
  core.setOutput("summaries", summaries);
  core.setOutput(
    "experiment_urls",
    summaries.flatMap(s => s.experimentUrl || []),
  );
  core.setOutput("comment_url", commentUrl);
  core.setOutput("score_regressions", scoreRegressions);
  core.setOutput(
    "metric_regressions",
    total(summaries.flatMap(s => Object.values(s.metrics ?? {}))),
  );
  return scoreRegressions;
}

interface ReportFilters {
  scores: string[];
  metrics: string[];
}

<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
const allSummaries: (ExperimentSummary | ExperimentFailure)[] = [];
function onSummary(
  summary: (ExperimentSummary | ExperimentFailure)[],
  reportFilters: ReportFilters,
) {
  allSummaries.push(...summary);
  runUpdateComments(false, reportFilters);
}

async function runUpdateComments(mustRun: boolean, reportFilters: ReportFilters) {
  queuedUpdates += 1;
  await updateComments(mustRun, reportFilters);
}

let queuedUpdates = 0;
let currentUpdate: Promise<void> = Promise.resolve();
async function updateComments(mustRun: boolean, reportFilters: ReportFilters) {
  if (queuedUpdates > 1 && !mustRun) {
    return;
  }

  currentUpdate = (async () => {
    while (queuedUpdates > 0) {
      const summaryTables = allSummaries.map(
        (summary: ExperimentSummary | ExperimentFailure, idx) => {
          // As a somewhat ridiculous hack, we know that we _first_ print errors, and then the summary,
          // for experiments that fail.
          if (idx > 0 && "errors" in allSummaries[idx - 1]) {
            return "";
          }
          if ("errors" in summary) {
            let prefix = "**‼️** ";
            if (idx < allSummaries.length - 1 && !("errors" in allSummaries[idx + 1])) {
              prefix += formatSummary(allSummaries[idx + 1] as ExperimentSummary, reportFilters);
            } else {
              prefix += `**${summary.evaluatorName} failed to run**`;
            }
            const errors = "```\n" + summary.errors.join("\n") + "\n```";
            return (
              prefix +
              "\n" +
              `<details>
<summary>Expand to see errors</summary>

${errors}

</details>`
            );
          }
          return formatSummary(summary, reportFilters);
        },
      );
      const comment =
        TITLE +
        (summaryTables.length > 0 ? summaryTables.join("\n\n") : "No experiments to report");
      await upsertComment(comment);
      queuedUpdates -= 1;
    }
  })();
  await currentUpdate;
}

interface ReportRow {
  name: string;
  avg: string;
  improvements?: number;
  regressions?: number;
}

=======
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
export function formatSummary(
  summary: ExperimentSummary,
  reportFilters: Partial<ReportFilters> = {},
) {
  const label = `${summary.projectName} (${summary.experimentName})`;
  const text = summary.experimentUrl
    ? `**[${label}](${summary.experimentUrl})**`
    : `**${label}**`;
  const { scoreRows, metricRows } = reportRows(summary, reportFilters);
  const table = formatResultsTable(scoreRows, metricRows);
  return table ? `${text}\n\n${table}` : text;
}

function reportRows(
  summary: ExperimentSummary,
  reportFilters: Partial<ReportFilters>,
): { scoreRows: ReportRow[]; metricRows: ReportRow[] } {
  const reportScores = reportFilters.scores ?? [];
  const reportMetrics = reportFilters.metrics ?? [];

  const scoreRows = Object.entries(summary.scores ?? {})
    .filter(([name]) => reportScores.length === 0 || reportScores.includes(name))
    .map(([name, scoreSummary]) => {
      let diffText = "";
<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
      if (scoreSummary.diff !== undefined) {
        const diffN = round(scoreSummary.diff, 2) * 100;
        diffText = " " + (scoreSummary.diff >= 0 ? `(+${diffN}pp)` : `(${diffN}pp)`);
=======
      if (scoreSummary.diff != null) {
        const diffN = round(scoreSummary.diff * 100, 2);
        diffText =
          " " + (scoreSummary.diff >= 0 ? `(+${diffN}pp)` : `(${diffN}pp)`);
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
      }

      return {
        name,
        avg: `${round(scoreSummary.score * 100, 1)}%`,
        delta: diffText.trim(),
        scorePercent: scoreSummary.score * 100,
        scoreChange:
          scoreSummary.diff == null
            ? undefined
            : round(scoreSummary.diff * 100, 2),
        baselinePercent:
          scoreSummary.diff == null
            ? undefined
            : (scoreSummary.score - scoreSummary.diff) * 100,
        improvements: scoreSummary.improvements,
        regressions: scoreSummary.regressions,
      };
    });

  const metricRows = Object.entries(summary.metrics ?? {})
    .filter(([name]) => reportMetrics.length === 0 || reportMetrics.includes(name))
    .map(([name, metricSummary]) => {
      let diffText = "";
      if (metricSummary.diff != null) {
        const diffN = round(metricSummary.diff, 2);
        diffText =
          " " +
          (metricSummary.diff >= 0
            ? `(+${diffN}${metricSummary.unit})`
            : `(${diffN}${metricSummary.unit})`);
      }
      return {
        name,
        avg: `${round(metricSummary.metric, 2)}${metricSummary.unit}`,
        delta: diffText.trim(),
        improvements: metricSummary.improvements,
        regressions: metricSummary.regressions,
      };
    });

  return { scoreRows, metricRows };
}

function formatResultsTable(scoreRows: ReportRow[], metricRows: ReportRow[]) {
  if (scoreRows.length === 0 && metricRows.length === 0) {
    return "";
  }

  const columns = ["Name", "Average", "Improvements", "Regressions"];
  const header = columns.join(" | ");
  // Right align the Improvements and Regressions column cells
  const separator = columns.map((_, idx) => (idx > 1 ? "---:" : ":---")).join(" | ");
  const sections = [
    formatResultSection("Scores", scoreRows),
    formatResultSection("Metrics", metricRows),
  ].filter(Boolean);

  return `${header}\n${separator}\n${sections.join("\n")}`;
}

function formatResultSection(title: "Scores" | "Metrics", rowData: ReportRow[]) {
  if (rowData.length === 0) {
    return "";
  }

  const rows = rowData.map(
<<<<<<< 1efc55134b6eb6b6f177c9d2e0305a6b7fd13f22
    ({ name, avg, improvements, regressions }) =>
      `${capitalize(name)} | ${avg} | ${
        improvements !== undefined && improvements > 0 ? `${improvements} 🟢` : `-`
      } | ${regressions !== undefined && regressions > 0 ? `${regressions} 🔴` : `-`}`,
=======
    ({ name, avg, delta, improvements, regressions }) =>
      `${capitalize(name)} | ${delta ? `${avg} ${delta}` : avg} | ${
        improvements !== undefined && improvements > 0
          ? `${improvements} 🟢`
          : `-`
      } | ${
        regressions !== undefined && regressions > 0 ? `${regressions} 🔴` : `-`
      }`,
>>>>>>> ae36e8fe22793fcc3c4390dae754adfeadbc78f7
  );

  return `**${title}** | | |\n${rows.join("\n")}`;
}

function round(n: number, decimals: number) {
  return Math.round(n * 10 ** decimals) / 10 ** decimals;
}

export async function run(): Promise<void> {
  await validateSubscription();
  try {
    await main();
  } catch (error) {
    core.setFailed(`${error}`);
  }
}
