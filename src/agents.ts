// Rules for every coding agent: a marked block in AGENTS.md (read by Codex, Cursor, Gemini CLI, Copilot,
// Kiro and others) and in CLAUDE.md when the repo has one that doesn't already import AGENTS.md.
// Re-running replaces the block; nothing outside the markers is touched.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const START = "<!-- quietloop:start -->";
const END = "<!-- quietloop:end -->";

export const AGENT_RULES = `${START}
## Checks (quietloop)

- While working, run \`quietloop --changed\`. Before saying you are done or committing, run \`quietloop full\`. Read only the summary it prints. If it says more lines are hidden, ask for exactly the lines you need with \`quietloop log <gate> --grep <text>\` (or \`--lines 40-80\`); don't open whole log files. Through MCP, \`detail: "compact"\` gives the shortest reply and \`get_job_log\` the same slices.
- A check is skipped when it already passed on exactly the same inputs. After a fix, re-run the same command.
- Never delete, skip or weaken a test, an assertion, a lint rule or a type check to make checks pass. If one is genuinely wrong, say so and why. \`quietloop guard\` lists such changes.
- A result marked FLAKY failed earlier on the same code: don't change code for it; mention it.
- When you hand work over, run \`quietloop receipt\` and include its output in your summary or pull request.
${END}`;

/** Text with the block added or replaced; `null` when nothing changes. */
export function withRules(text: string): string | null {
  const block = AGENT_RULES;
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  let next: string;
  if (s >= 0 && e > s) next = text.slice(0, s) + block + text.slice(e + END.length);
  else next = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${block}\n`;
  return next === text ? null : next;
}

export function writeAgentRules(root: string): string[] {
  const done: string[] = [];
  const agents = path.join(root, "AGENTS.md");
  const a = existsSync(agents) ? readFileSync(agents, "utf8") : "";
  const nextA = withRules(a);
  if (nextA !== null) { writeFileSync(agents, nextA); done.push(a ? "updated AGENTS.md" : "created AGENTS.md"); }
  const claude = path.join(root, "CLAUDE.md");
  if (existsSync(claude)) {
    const c = readFileSync(claude, "utf8");
    if (!/^@AGENTS\.md\s*$/m.test(c)) {
      const nextC = withRules(c);
      if (nextC !== null) { writeFileSync(claude, nextC); done.push("updated CLAUDE.md"); }
    }
  }
  return done;
}
