// pi's half of settings loading (amendment F2): pi's `getSettings()` is pre-merged, so the
// settings layer reads pi's own files itself. This adapter supplies what only pi knows: the
// agent directory and whether the project is trusted (`ctx.isProjectTrusted`, read on every load).

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  fileReaders,
  loadSettings,
  piSettingsPaths,
  type SettingsReaders,
} from "@jszaday/pelegate/settings/sources";
import type { Resolved } from "@jszaday/pelegate/settings/resolve";

/** pi's agent directory (PI_CODING_AGENT_DIR, else pi's default). */
export function piAgentDir(): string {
  return getAgentDir();
}

export interface PiSettingsInput {
  agentDir: string;
  /** The session's working directory; its `.pi/settings.json` is the project layer. */
  cwd: string;
  /** pi's `ctx.isProjectTrusted`; an untrusted project's file is reported, never applied. */
  isProjectTrusted(): boolean;
}

/** Readers over `<agentDir>/settings.json` and `<cwd>/.pi/settings.json`. */
export function piSettingsReaders(input: PiSettingsInput): SettingsReaders {
  return fileReaders({
    ...piSettingsPaths(input.agentDir, input.cwd),
    isProjectTrusted: () => input.isProjectTrusted(),
  });
}

/** Loads and resolves pelegate's settings for this session. Never throws; problems are issues. */
export function loadPiSettings(input: PiSettingsInput): Resolved {
  return loadSettings(piSettingsReaders(input));
}
