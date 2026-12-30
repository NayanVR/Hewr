export type Known = { host: string; keys: string[]; open: string[]; perDay: number; sample: { [name: string]: string } };
export const KNOWN: { [service: string]: Known };
export const PER_DAY: number;
export const servicesOf: (list: { services?: object }) => (Omit<Known, "host"> & { service: string; host: string | null; secret: string[] })[];
