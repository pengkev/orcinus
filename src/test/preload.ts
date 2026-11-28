import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORCA_HOME = mkdtempSync(join(tmpdir(), "orca-test-home-"));
delete process.env.ORCA_SCRIPTED;
delete process.env.ORCA_SELF;
