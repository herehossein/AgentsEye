import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const distBundle = path.resolve('dist/agentsEye.mjs');
const skillDir = path.resolve('skill');
const skillRefsDir = path.join(skillDir, 'references');

// 1. Rebuild standalone JS bundle in dist/ (also enforces package.json <-> TOOL_VERSION SSOT)
execFileSync(process.execPath, [path.resolve('scripts/build.mjs')], { stdio: 'inherit' });

// 2. Sync compiled bundle and references/ into skill/, preserving skill/SKILL.md untouched
fs.mkdirSync(skillDir, { recursive: true });
fs.copyFileSync(distBundle, path.join(skillDir, 'agentsEye.mjs'));
fs.rmSync(skillRefsDir, { recursive: true, force: true });
fs.cpSync(path.resolve('references'), skillRefsDir, { recursive: true });

console.log(`Synced skill bundle and references into: ${skillDir}`);
