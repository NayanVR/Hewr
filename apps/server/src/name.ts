const FILLER = /^(please|can you|could you|hi|hey|hello|i|i'd|want|need|like|would|to|build|make|create|design|me|us|a|an|the|simple|small|nice|new|app|website|page|tool|for|that|which|where|my|our)$/i;
const END = /[.,;:!?\n]| (?:that|which|where|so|with|and|because|to) /i;

/** A short working name from the first request: "Build me a booking page for my salon" is "Booking page for my salon". */
export function nameFrom(prompt: string): string {
  const words = prompt.trim().split(/\s+/);
  while (words.length > 1 && FILLER.test(words[0]!)) words.shift();
  const phrase = words.join(" ").split(END)[0]!.split(" ").slice(0, 6).join(" ").slice(0, 40).trim();
  return phrase ? phrase[0]!.toUpperCase() + phrase.slice(1) : "New app";
}
