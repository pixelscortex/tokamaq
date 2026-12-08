const csi = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const osc = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\x9d]*(?:\x07|\x1b\\|\x9c)/g;
const hiddenControls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function formatProblemText(message: string): string {
  return message
    .replace(osc, "")
    .replace(csi, "")
    .replace(/\r\n?/g, "\n")
    .replace(
      hiddenControls,
      (character) => `\\u${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
    );
}
