import type { Database } from "bun:sqlite";
import type { GitResolver } from "../git.ts";
import type { SourceAdapter } from "../sources/adapter.ts";
import type { Operand, OperandValue, OptionTable, OptionValues } from "./args.ts";

export interface CommandContext<A, O = string | undefined> {
  args: A;
  operand: O;
  now: number;
  cwd: string;
  resolveGit: GitResolver;
  adapters: SourceAdapter[];
  dbPath: string;
  // Emits NOW, before the command returns: digest drain makes model calls over
  // minutes, and buffering would make a hung call look like a slow one.
  progress: (line: string) => void;
  warn: (line: string) => void;
}

export interface CommandInput<A, O = string | undefined> extends CommandContext<A, O> {
  db: Database;
}

export interface CommandOutput {
  // Presence of the key is what the dispatcher checks, so a deliberate `null`
  // is emitted rather than treated as missing.
  json?: unknown;
  lines?: string[];
  empty?: string;
  exitCode?: number;
}

export type Command = { options: OptionTable; operand?: Operand } & (
  | { needsDb: true; run: (input: CommandInput<Record<string, unknown>>) => CommandOutput }
  | { needsDb: false; run: (context: CommandContext<Record<string, unknown>>) => CommandOutput }
);

export interface CommandGroup {
  subcommands: Record<string, Command>;
  unknownAction: (action: string | undefined) => string;
}

export type CommandNode = Command | CommandGroup;

export const isGroup = (node: CommandNode): node is CommandGroup => "subcommands" in node;

export const eachCommand = (entries: Iterable<[string, CommandNode]>): [string, Command][] =>
  [...entries].flatMap(([name, node]) =>
    isGroup(node)
      ? Object.entries(node.subcommands).map(([action, sub]): [string, Command] => [
          `${name} ${action}`,
          sub,
        ])
      : [[name, node] as [string, Command]],
  );

export const defineCommand = <
  T extends OptionTable,
  const O extends Operand | undefined = undefined,
>(spec: {
  options: T;
  operand?: O;
  run: (input: CommandInput<OptionValues<T>, OperandValue<O>>) => CommandOutput;
}): Command => ({
  options: spec.options,
  operand: spec.operand,
  needsDb: true,
  run: (input) => spec.run(input as unknown as CommandInput<OptionValues<T>, OperandValue<O>>),
});

export const defineDbLessCommand = <T extends OptionTable>(spec: {
  options: T;
  run: (context: CommandContext<OptionValues<T>>) => CommandOutput;
}): Command => ({
  options: spec.options,
  needsDb: false,
  run: (context) => spec.run(context as unknown as CommandContext<OptionValues<T>>),
});
