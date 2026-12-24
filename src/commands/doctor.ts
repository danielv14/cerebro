import { buildStampLine } from "../build-stamp.ts";
import { dbFileSize } from "../db.ts";
import { type Check, type DoctorReport, runDoctor } from "../doctor.ts";
import { deployedBinaryPath, settingsPath } from "../paths.ts";
import { humanBytes } from "../render.ts";
import { flag, type OptionTable } from "./args.ts";
import { defineCommand } from "./command.ts";

const MARKER: Record<Check["status"], string> = {
  ok: "ok  ",
  warn: "warn",
  fail: "FAIL",
  unknown: "?   ",
};

export const doctorReport = (
  report: DoctorReport,
  dbPath: string,
  dbBytes: number | null,
): string[] => {
  const lines = [
    `running    ${buildStampLine(report.build)}`,
    `database   ${dbPath}${dbBytes === null ? "" : ` (${humanBytes(dbBytes)})`}`,
  ];
  let group = "";
  for (const check of report.checks) {
    if (check.group !== group) {
      group = check.group;
      lines.push("", group);
    }
    const remedy = check.remedy ? `  -> ${check.remedy}` : "";
    lines.push(`  ${MARKER[check.status]}  ${check.label.padEnd(18)}${check.detail}${remedy}`);
  }
  if (report.skipped) {
    const kindWidth = Math.max(0, ...report.skipped.map((skipped) => skipped.kind.length));
    lines.push("", "Skipped by the indexer");
    for (const skipped of report.skipped) {
      lines.push(
        `  ${String(skipped.count).padStart(7)}  ${skipped.kind.padEnd(kindWidth)}  ${skipped.sample}`,
      );
    }
  }
  const count = (status: Check["status"]): number =>
    report.checks.filter((check) => check.status === status).length;
  const failed = count("fail");
  const warned = count("warn");
  const unknown = count("unknown");
  const verdict =
    failed > 0
      ? `${failed} check(s) FAILED`
      : unknown > 0
        ? "No check failed"
        : "All checks passed";
  const warnings = failed > 0 || warned > 0 ? `, ${warned} warning(s)` : "";
  const unchecked = unknown > 0 ? `, ${unknown} could not be checked` : "";
  lines.push("", `${verdict}${warnings}${unchecked}.`);
  return lines;
};

const options = { full: flag(), json: flag() } satisfies OptionTable;

export const doctorCommand = defineCommand({
  options,
  run: ({ db, args, dbPath, adapters }) => {
    const report = runDoctor(db, dbPath, {
      deployedBinary: deployedBinaryPath(),
      settingsFile: settingsPath(),
      adapters,
      full: args.full,
    });
    const dbBytes = dbFileSize(dbPath);
    return {
      json: { ...report, dbPath, dbBytes },
      lines: doctorReport(report, dbPath, dbBytes),
      exitCode: report.ok ? 0 : 1,
    };
  },
});
