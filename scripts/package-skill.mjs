import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const distBundle = path.resolve('dist/agentsEye.mjs');
const skillDir = path.resolve('skills/agents-eye');

// 1. Rebuild standalone JS bundle in dist/ (also enforces package.json <-> TOOL_VERSION SSOT)
execFileSync(process.execPath, [path.resolve('scripts/build.mjs')], { stdio: 'inherit' });

// 2. Copy compiled bundle into skills/agents-eye/, keeping SKILL.md and references/ untouched
fs.mkdirSync(skillDir, { recursive: true });
fs.copyFileSync(distBundle, path.join(skillDir, 'agentsEye.mjs'));

console.log(`Synced compiled bundle into: ${path.join(skillDir, 'agentsEye.mjs')}`);
