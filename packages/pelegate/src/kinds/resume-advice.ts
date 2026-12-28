// What a text says instead of offering `resume_agent` for a Claude Code agent, which cannot be
// resumed. Every text about one agent takes its advice from here; resume-advice.test.ts counts the
// places that name the tool.

export const CLAUDE_CANNOT_RESUME =
  "It ran on Claude Code, which cannot be resumed; to go on, start a new agent with delegate_agent and attach the earlier work as files.";

/** `pi` for a pi agent, else `claudeText`. */
export const resumeAdvice = (
  claude: boolean,
  pi: string,
  claudeText: string = CLAUDE_CANNOT_RESUME,
): string => (claude ? claudeText : pi);

/** The closing sentence of a notice about several stopped agents; `claude` names those on Claude Code. */
export function keptForResume(stopped: readonly string[], claude: ReadonlySet<string>): string {
  const lost = stopped.filter((label) => claude.has(label));
  if (lost.length === 0) return "Their sessions are kept for resume_agent.";
  const not = `${lost.join(", ")} ran on Claude Code and cannot be resumed; start new agents with delegate_agent.`;
  return lost.length === stopped.length
    ? not
    : `The other sessions are kept for resume_agent. ${not}`;
}
