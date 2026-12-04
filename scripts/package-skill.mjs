import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('dist');
const stageDir = path.join(distDir, 'agents-eye');
const zipPath = path.join(distDir, 'agents-eye.zip');

// 1. Rebuild standalone bundle (also enforces package.json <-> TOOL_VERSION SSOT)
execFileSync(process.execPath, [path.resolve('scripts/build.mjs')], { stdio: 'inherit' });

// 2. Assemble dist/agents-eye/ with agentsEye.mjs, SKILL.md, and references/
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });
fs.copyFileSync(path.join(distDir, 'agentsEye.mjs'), path.join(stageDir, 'agentsEye.mjs'));
fs.copyFileSync(path.resolve('SKILL.md'), path.join(stageDir, 'SKILL.md'));
fs.cpSync(path.resolve('references'), path.join(stageDir, 'references'), { recursive: true });

// 3. Package dist/agents-eye/ into dist/agents-eye.zip
fs.rmSync(zipPath, { force: true });
if (process.platform === 'win32') {
  const src = stageDir.replace(/'/g, "''");
  const dst = zipPath.replace(/'/g, "''");
  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${src}' -DestinationPath '${dst}' -Force`],
    { stdio: 'inherit' },
  );
} else {
  execFileSync('zip', ['-r', '-q', 'agents-eye.zip', 'agents-eye'], {
    cwd: distDir,
    stdio: 'inherit',
  });
}

console.log(`Skill folder ready: ${stageDir}`);
console.log(`Skill ZIP ready:    ${zipPath}`);
