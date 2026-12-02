export type Output = {
  line(text: string): void;
  warn(text: string): void;
  bold(text: string): string;
  dim(text: string): string;
};

export function consoleOutput(stream: NodeJS.WriteStream = process.stdout, env: NodeJS.ProcessEnv = process.env): Output {
  const color = Boolean(stream.isTTY) && !env.NO_COLOR && env.TERM !== "dumb";
  const wrap = (open: number, close: number) => (text: string) => color ? `\u001b[${open}m${text}\u001b[${close}m` : text;
  return {
    line: (text) => stream.write(`${text}\n`),
    warn: (text) => process.stderr.write(`${text}\n`),
    bold: wrap(1, 22),
    dim: wrap(2, 22)
  };
}

/** For tests: collects what would have been printed. */
export function memoryOutput(): Output & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    line: (text) => { lines.push(text); },
    warn: (text) => { lines.push(text); },
    bold: (text) => text,
    dim: (text) => text
  };
}

/** Text from a server or a skill, made safe to print: no terminal control codes. */
export function plain(text: string, max = 200): string {
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}
