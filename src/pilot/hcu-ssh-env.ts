/**
 * #750: the ONE environment every HCU `ssh` gets, whoever spawns it.
 *
 * The agent's actuator `ssh` runs inside `myco-hcu`, which Claude Code starts, and Claude Code
 * itself runs under the pilot's child allowlist (`CHILD_ENV_ALLOWLIST`, `claudeDriver`). The
 * pre-agent probe's `ssh` runs in the harness process, whose environment is the operator's
 * full one (an SSH agent socket, for example). Before #750 the probe inherited all of that, so
 * the probe could pass while the actuator's `ssh` failed (key auth through the agent socket),
 * and the agent's first tool call turned a harness failure into a counted NOT DONE.
 *
 * Now `openHcuSession` (`./hcu-ssh.ts`), the channel both paths call, always spawns `ssh` with
 * `hcuSshEnv(source)`: the allowlisted names copied from `source`, nothing else. For the probe
 * the source is the harness's environment; for the actuator it is the environment Claude Code
 * passed down (already allowlisted). The names that reach `ssh` are therefore the same on both
 * paths (`test/pilot/hcu-ssh-env.test.ts` compares the names a fake `ssh` received from the real
 * probe and the real actuator CLI; values are never compared, printed or logged).
 *
 * The only environment read on either HCU path is here, and only the allowlisted names.
 */
import { CHILD_ENV_ALLOWLIST, childEnv } from "./claude-cli.ts";

export type EnvSource = Readonly<Record<string, string | undefined>>;

/** The allowlisted environment for an HCU `ssh`, from `source` (default: this process's). */
export function hcuSshEnv(source: EnvSource = process.env): Record<string, string> {
  return childEnv(source, CHILD_ENV_ALLOWLIST);
}
