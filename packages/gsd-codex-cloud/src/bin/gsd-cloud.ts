#!/usr/bin/env node

import { runGsdCloud } from "../launcher.js";

const exitCode = await runGsdCloud();
process.exit(exitCode);
