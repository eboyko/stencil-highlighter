import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Even clipboard imports initialize the SDK profile. Keep it alive across all test files.
export const profile = mkdtempSync(join(tmpdir(), "stencil-highlighter-profile-"));

process.env.OMP_PROFILE = "default";
process.env.PI_CODING_AGENT_DIR = profile;
process.once("exit", () => rmSync(profile, { recursive: true, force: true }));
