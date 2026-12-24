import { maintainFtsIndexes } from "../fts-index.ts";
import type { OptionTable } from "./args.ts";
import { defineCommand } from "./command.ts";

const options = {} satisfies OptionTable;

export const maintainCommand = defineCommand({
  options,
  run: ({ db }) => {
    const rebuilt = maintainFtsIndexes(db);
    db.run("PRAGMA optimize");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    return {
      lines: [
        ...rebuilt.map((index) => `Rebuilt damaged search index: ${index}`),
        "Maintenance done: FTS indexes optimized, planner stats refreshed, WAL truncated.",
      ],
    };
  },
});
