export interface SmokeArgs {
  from: string | undefined;
  to: string | undefined;
  json: boolean;
  help: boolean;
}

export function parseSmokeArgs(argv: readonly string[]): SmokeArgs;
