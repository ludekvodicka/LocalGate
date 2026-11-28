#!/usr/bin/env node
// Runs the TypeScript sources directly with no build step: Node 24 strips types natively, and
// Bun executes TypeScript directly when launched through bun.
import { LocalgateCli } from "../logic/cli/localgateCli.ts";

process.exitCode = await LocalgateCli.main(process.argv.slice(2));
