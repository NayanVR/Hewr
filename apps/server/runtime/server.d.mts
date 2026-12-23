export type Step = { name: string; sql: string; hash: string };
export const RUNTIME: { date: string; flags: string[] };
export const hasServer: (root: string) => boolean;
export const bindingOf: (key: string) => string;
export const readSteps: (root: string, key: string) => Step[];
export const STEPS_TABLE: string;
export const STEPS_DONE: string;
export const compareSteps: (steps: Step[], done: { name: string; hash: string }[]) => { pending: Step[]; rewritten: string | null };
export const stepSql: (step: Step) => string;
