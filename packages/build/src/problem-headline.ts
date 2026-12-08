import { realpathSync } from "node:fs";

/**
 * The line a person should read first in failed build output.
 *
 * Build tools print the source of the frame that threw before the error itself,
 * so the first line of the output is a line of the tool's own code. The window
 * shows the first line of a problem as the notice, so the error goes first.
 */
export function problemHeadline(output: string, root: string): string | undefined {
  const found = output.split("\n").find((line) => /^error: \S/.test(line));
  if (!found) return undefined;
  let text = found.slice("error: ".length).trim();
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // A folder that cannot be resolved keeps the path as written.
  }
  // Longest first: the resolved folder may contain the written one.
  for (const folder of [real, root].sort((a, b) => b.length - a.length)) {
    if (folder) text = text.replaceAll(`${folder}/`, "").replaceAll(`${folder}\\`, "");
  }
  return text || undefined;
}

/** Failed build output with its headline first, unless it already starts with it. */
export function withHeadline(output: string, root: string): string {
  const headline = problemHeadline(output, root);
  if (!headline || output.trimStart().startsWith(headline)) return output;
  return `${headline}\n\n${output}`;
}
