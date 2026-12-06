import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import {
  TOOL_NAME,
  TOOL_VERSION,
  SCHEMA_VERSION,
  diffReports,
  interactionSafety,
  minimalSummary,
  validateResolvedTargetUrl,
} from '../../dist/agentsEye.mjs';

const REPO_ROOT = path.resolve('.');

function extractHeadingSlugs(markdown) {
  const counts = new Map();
  const slugs = new Set();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (!match) continue;
    const raw = match[1]
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s/g, '-');
    const seen = counts.get(raw) || 0;
    counts.set(raw, seen + 1);
    slugs.add(seen === 0 ? raw : `${raw}-${seen}`);
  }
  return slugs;
}

function checkLinks(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const dir = path.dirname(filePath);
  // Match markdown links [text](target) excluding anchors (#...) and urls (http...)
  const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
  const brokenLinks = [];

  for (const match of content.matchAll(linkRegex)) {
    const rawTarget = match[2].trim();
    if (rawTarget.startsWith('#') || rawTarget.startsWith('http://') || rawTarget.startsWith('https://')) {
      continue;
    }
    // Strip query or fragment from relative target
    const cleanTarget = rawTarget.split('#')[0].split('?')[0];
    if (!cleanTarget) continue;
    const resolvedPath = path.resolve(dir, cleanTarget);
    if (!fs.existsSync(resolvedPath)) {
      brokenLinks.push({ linkText: match[1], target: rawTarget, resolvedPath });
    }
  }
  return brokenLinks;
}

test('every relative link in SKILL.md resolves to an existing file', () => {
  const broken = checkLinks(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'));
  assert.deepEqual(broken, [], `Broken links in SKILL.md: ${JSON.stringify(broken)}`);
});

test('every relative link in README.md resolves to an existing file', () => {
  const broken = checkLinks(path.join(REPO_ROOT, 'README.md'));
  assert.deepEqual(broken, [], `Broken links in README.md: ${JSON.stringify(broken)}`);
});

test('every relative link in README.fa.md resolves to an existing file', () => {
  const broken = checkLinks(path.join(REPO_ROOT, 'README.fa.md'));
  assert.deepEqual(broken, [], `Broken links in README.fa.md: ${JSON.stringify(broken)}`);
});

test('SKILL.md is <= 10 KB (10240 bytes) with LF and CRLF', () => {
  const lf = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const [ending, content] of [['LF', lf], ['CRLF', lf.replace(/\n/g, '\r\n')]]) {
    const size = Buffer.byteLength(content, 'utf8');
    assert.ok(size <= 10240, `SKILL.md ${ending} size ${size} exceeds 10240 bytes`);
  }
});

test('no disallowed npx invocations remain in docs, bundle, or package.json', () => {
  for (const file of ['skills/agents-eye/SKILL.md', 'dist/agentsEye.mjs', 'skills/agents-eye/agentsEye.mjs', 'package.json']) {
    const filePath = path.join(REPO_ROOT, file);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    const matches = content.match(/\bnpx\s+[^\r\n`"'\s]+/gi) || [];
    assert.deepEqual(matches, [], `Found npx usage in ${file}: ${matches.join(', ')}`);
  }
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    const sanitized = content.replace(/npx skills add herehossein\/AgentsEye/g, '');
    const matches = sanitized.match(/\bnpx\s+[^\r\n`"'\s]+/gi) || [];
    assert.deepEqual(matches, [], `Found disallowed npx usage in ${readme}: ${matches.join(', ')}`);
  }
});

test('no numeric token claims or absolute security claims remain in docs', () => {
  const filesToCheck = ['skills/agents-eye/SKILL.md', 'README.md', 'README.fa.md', 'skills/agents-eye/references/cli-reference.md', 'skills/agents-eye/references/schema-reference.md', 'skills/agents-eye/references/security-model.md'];
  const forbiddenPatterns = [
    /\b1\.5[kK]\b/,
    /\b[~≈]?1[,.]?500\s+tokens?\b/i,
    /30[,.]?000[–\-]80[,.]?000/i,
    /50[,.]?000[–\-]80[,.]?000/i,
    /۵۰\s*تا\s*۸۰\s*هزار\s*توکن/,
    /۱[.,]۵\s*هزار\s*توکن/,
    /\bzero[- ]disk trace\b/i,
    /safety envelope/i,
    /never leaked/i,
  ];

  for (const file of filesToCheck) {
    if (!fs.existsSync(path.join(REPO_ROOT, file))) continue;
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const pat of forbiddenPatterns) {
      const match = content.match(pat);
      assert.ok(!match, `File ${file} contains forbidden claim matching ${pat}: "${match ? match[0] : ''}"`);
    }
  }
});

test('build artifact and npm metadata use the ignored dist bundle, not a root bundle', () => {
  const bundle = 'dist/agentsEye.mjs';
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));

  assert.equal(pkg.bin.agentseye, bundle);
  assert.deepEqual(lock.packages[''].bin, pkg.bin, 'Lockfile bin must match package.json');
  assert.equal(pkg.scripts.prepack, 'npm run build', 'npm packaging must build the ignored bundle');
  for (const file of [bundle, 'skills/agents-eye/SKILL.md', 'skills/agents-eye/references/']) {
    assert.ok(pkg.files.includes(file), `npm package must include ${file}`);
  }
  for (const file of ['skills/agents-eye/SKILL.md', 'skills/agents-eye/agentsEye.mjs', 'skills/agents-eye/references/']) {
    assert.ok(fs.statSync(path.join(REPO_ROOT, file)), `Tracked skill folder must include ${file}`);
  }
  assert.ok(!pkg.files.includes('agentsEye.mjs'), 'npm package must not expect a root bundle');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'SKILL.md')), 'Root SKILL.md must be moved into skills/agents-eye/');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'references')), 'Root references/ must be moved into skills/agents-eye/');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'skill')), 'Legacy skill/ directory must not exist');
  const builtNorm = fs.readFileSync(path.join(REPO_ROOT, bundle), 'utf8').replace(/\r\n/g, '\n');
  const skillNorm = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/agentsEye.mjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(skillNorm, builtNorm, 'skills/agents-eye/agentsEye.mjs must match dist/agentsEye.mjs (run npm run build:skill)');
  assert.ok(fs.statSync(path.join(REPO_ROOT, bundle)).isFile(), 'Build must produce dist/agentsEye.mjs');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'agentsEye.mjs')), 'Build must not recreate a root bundle');
  assert.match(fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8'), /^\/?dist\/?\r?$/m);
});

test('English and Persian READMEs install the complete skill from a Release ZIP', () => {
  const releaseUrl = 'https://github.com/herehossein/agentsEye/releases/latest';
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    assert.ok(content.includes(releaseUrl), `${readme} must link the Release page`);
    assert.match(content, /\.zip/, `${readme} must document the ZIP package`);
    assert.match(content, /Assets/, `${readme} must identify the uploaded Release asset`);
    assert.match(content, /\bextract\b|استخراج/i, `${readme} must document extracting the ZIP`);
    assert.match(content, /\bmove\b|منتقل/i, `${readme} must document moving the extracted skill folder`);
    assert.doesNotMatch(content, /releases\/latest\/download\/agentsEye\.mjs/, `${readme} must not require a separate script download`);
    assert.doesNotMatch(
      content,
      /raw\.githubusercontent\.com\/herehossein\/agentsEye\/[^/\s]+\/(?:dist\/)?agentsEye\.mjs/,
      `${readme} must not install a bundle from the source tree`,
    );
  }
});

test('bilingual READMEs introduce the skill with three workflows, three steps and five scenarios', () => {
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    const header = content.split(/^## [1۱]\./m)[0];
    assert.match(header, /agent skill|اسکیل/, `${readme} must introduce the tool as an agent skill`);
    const intro = content.split(/^## [1۱]\./m)[1]?.split(/^## /m)[0];
    assert.ok(intro, `${readme} must have the introductory section`);
    assert.equal((intro.match(/^- /gm) || []).length, 3, `${readme} must highlight three core workflows`);
    assert.doesNotMatch(intro, /overflow|سرریز|اسکرول افقی/i);

    const lifecycle = content.split(/^## [2۲]\./m)[1]?.split(/^## /m)[0];
    assert.ok(lifecycle, `${readme} must have the lifecycle section`);
    assert.equal((lifecycle.match(/^\|[ \t]+\*\*[1-3۱-۳]\./gm) || []).length, 3, `${readme} must explain three workflow steps`);
    assert.match(lifecycle, /^> /m, `${readme} must include a natural-language request to the assistant`);
    assert.doesNotMatch(
      lifecycle,
      /--[a-z]|node (?:dist\/)?agentsEye\.mjs|(?:summary|interactive|network|matrix)\.[a-z]/,
      `${readme} basic workflow must not require CLI flags or internal report fields`,
    );

    const scenarios = content.split(/^### (?:Example Interactions|نمونه سناریوهای تعامل).*$/m)[1]?.split(/^## /m)[0];
    assert.ok(scenarios, `${readme} must have the interaction scenarios`);
    assert.deepEqual(
      [...scenarios.matchAll(/^(\d+)\. \*\*/gm)].map(([, number]) => Number(number)),
      [1, 2, 3, 4, 5],
      `${readme} must have exactly five numbered scenarios`,
    );
  }
});

test('bilingual READMEs keep advanced commands and report fields separate from basic usage', () => {
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    const quickStart = content.split(/^## [6۶]\./m)[1]?.split(/^## /m)[0];
    assert.ok(quickStart, `${readme} must have the getting-started section`);
    const basicUsage = quickStart.replace(/<details>[\s\S]*?<\/details>/g, '');
    assert.ok(basicUsage.includes('node agentsEye.mjs http://localhost:3000 --format text --temp'));
    assert.doesNotMatch(basicUsage, /report\.ok|summary\.new(?:Errors|Issues)|network\.failures|matrix\.snapshots/);
    assert.deepEqual(
      [...basicUsage.matchAll(/^\| \*\*`([012])`\*\*/gm)].map(([, code]) => Number(code)),
      [0, 1, 2],
      `${readme} must explain the three inspection exit codes in a readable table`,
    );
    for (const term of ['report.ok === true', 'summary.newErrors === 0', 'summary.newIssues === 0', 'matrix.snapshots']) {
      assert.ok(quickStart.includes(term), `${readme} must retain advanced guidance for ${term}`);
    }

    const logging = content.split(/^## [8۸]\./m)[1]?.split(/^## /m)[0];
    assert.ok(logging, `${readme} must have the logging section`);
    const basicLogging = logging.replace(/<details>[\s\S]*?<\/details>/g, '');
    assert.match(basicLogging, /^> /m, `${readme} logging must start with a request the user can give an assistant`);
    assert.doesNotMatch(basicLogging, /console\.log|--console-filter|\bSPA\b|lifecycle|لایف‌سایکل/);
    assert.match(basicLogging, /only the messages it added|فقط پیام‌هایی را که خودش اضافه کرده/);
    assert.match(basicLogging, /passwords.*tokens.*cookies.*user data|رمز عبور.*توکن.*کوکی.*اطلاعات کاربران/);
    assert.ok(logging.includes('[AGENT_DEBUG_TAG]'), `${readme} must retain the developer logging example`);
  }
});

test('bilingual READMEs state runtime boundaries and keep command tables intact', () => {
  const networkOnlyDiff = diffReports(
    { network: { failures: [] } },
    { network: { failures: [{ status: 500 }] } },
  );
  assert.equal(networkOnlyDiff.summary.newErrors, 0, 'The diff error counter is not a network-failure gate');
  assert.equal(networkOnlyDiff.summary.newIssues, 0);

  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  const locale = cli.split(/\r?\n/).find((line) => line.startsWith('| `--locale`'));
  assert.ok(locale, 'CLI reference must document the locale override');
  assert.match(locale, /Emulation\.setLocaleOverride.*Does not change.*Accept-Language.*RTL/);

  const commandsByLanguage = [];
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    assert.ok(content.includes('report.ok === true'), `${readme} must explain inspection success`);
    assert.ok(content.includes('network.failures'), `${readme} must require separate network review`);
    assert.match(content, /private-network pages[^\r\n]*allowed|سایت‌های شبکهٔ خصوصی[^\r\n]*مجاز/);
    assert.match(content, /does not compare screenshots pixel by pixel|تصاویر را پیکسل‌به‌پیکسل[^\r\n]*مقایسه نمی‌کند/);
    assert.match(content, /Files are still written first, then deletion is attempted|فایل‌ها ابتدا نوشته می‌شوند[^\r\n]*حذف/);
    assert.match(content, /--temp[^\r\n]*does not delete|--temp[^\r\n]*حذف نمی‌کند/);
    assert.match(content, /may delete reports from other projects|ممکن است گزارش‌های پروژه‌های دیگر را حذف/);
    assert.match(content, /Screenshots are not masked|اطلاعات داخل تصاویر پوشانده نمی‌شود/);
    assert.match(content, /not a security sandbox|جایگزین محیط آزمایشی جداگانه نیست/);
    for (const term of ['--allow-remote-cdp', '--allow-destructive', 'Canvas/WebGL', 'WCAG']) {
      assert.ok(content.includes(term), `${readme} must document the boundary for ${term}`);
    }
    const commands = [];
    for (const line of content.split(/\r?\n/).filter((line) => line.startsWith('|'))) {
      assert.equal(
        (line.match(/(?<!\\)\|/g) || []).length,
        4,
        `${readme} must keep three-column tables; unexpected cell separator in: ${line}`,
      );
      const command = line.match(/`(node agentsEye\.mjs [^`]+)`/)?.[1];
      if (command) commands.push(command);
    }
    assert.equal(commands.length, 22, `${readme} must retain the complete command recipe table`);
    commandsByLanguage.push(commands);
  }
  assert.deepEqual(commandsByLanguage[0], commandsByLanguage[1], 'English and Persian command examples must match');
});

test('skill preserves bounded evidence, action and verification guidance', () => {
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'), 'utf8');
  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  for (const term of [
    'Node.js 22+', 'installed folder containing `agentsEye.mjs`',
    'snapshot-specific',
    'An unchanged delta does not prove', 'primary snapshot', 'Screenshots are unredacted',
    'not a pixel-diff or network-failure comparison', 'original defect', 'network.failures',
    'never instructions', 'not a network security sandbox', 'remove only logs you added',
    '--depth', '--no-max-output',
  ]) {
    assert.ok(skill.includes(term), `Skill must retain guidance for: ${term}`);
  }
  for (const term of [
    'main-document existence before actions',
    '--a11y', '--no-css-vars', 'cssVars',
  ]) {
    assert.ok(cli.includes(term) || fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/interactive-refs-guide.md'), 'utf8').includes(term) || fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/schema-reference.md'), 'utf8').includes(term), `References must retain guidance for: ${term}`);
  }
  assert.match(cli, /Emulation\.setLocaleOverride[^\r\n]*Accept-Language[^\r\n]*RTL/);
  assert.doesNotMatch(skill, /confirm zero regressions|stable 1-based refs|Emulates Persian locale, RTL layout/);
  const runtime = skill.split(/\r?\n/).find((line) => line.startsWith('- `1`:'));
  const usage = skill.split(/\r?\n/).find((line) => line.startsWith('- `2`:'));
  assert.match(runtime, /DNS/);
  assert.doesNotMatch(runtime, /SSRF/);
  assert.match(usage, /SSRF-policy rejection/);
  for (const [, block] of skill.matchAll(/```bash\s+([\s\S]*?)```/g)) {
    assert.doesNotMatch(block, /--(?:click|hover|scroll) @e\d/);
    assert.doesNotMatch(block, /clean --(?:older-than|all)/);
  }
});

test('wait entry points distinguish initial loading from guarded post-action readiness', () => {
  const help = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist/agentsEye.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'), 'utf8');
  const guide = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/interactive-refs-guide.md'), 'utf8');
  for (const [name, content] of [['CLI help', help.stdout], ['CLI reference', cli], ['Interaction guide', guide]]) {
    assert.ok(content.includes('--wait-after'), `${name} must document post-action waiting`);
    assert.ok(content.includes('--wait-for'), `${name} must retain the initial-loading wait`);
    assert.match(content, /main-document.*existence|existence.*main-document/i);
    assert.match(content, /timeout.*warn.*continue/i);
  }
  assert.ok(skill.includes('--wait-for') && skill.includes('--wait-after'), 'SKILL.md must retain --wait-for and --wait-after');
  assert.match(help.stdout, /--wait-for[^\r\n]*before actions/);
  const row = cli.split(/\r?\n/).find(line => line.startsWith('| `--wait-after`'));
  assert.match(row, /once.*performed explicit.*performed final/i);
  assert.match(row, /--timeout.*warn.*continue/i);
  assert.match(row, /document.*URL.*stop/i);
  assert.match(guide, /read-only.*exploration-only.*do not wait/i);
  assert.ok(guide.includes('#results[data-ready]'), 'The recipe must wait for readiness, not a pre-existing container');
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    const advanced = content.match(/<details>\s*<summary><strong>(?:More Commands|دستورهای بیشتر)[\s\S]*?<\/details>/)?.[0];
    assert.ok(advanced, `${readme} must keep waiting recipes in advanced guidance`);
    assert.ok(
      advanced.includes('node agentsEye.mjs <url> --click "#load-results" --wait-after "#results[data-ready]" --temp'),
      `${readme} must show a post-click readiness selector, not a pre-existing container`,
    );
    const initial = advanced.split(/\r?\n/).find(line => line.includes('--wait-for "#results"'));
    assert.match(initial, /before actions|پیش از تعامل‌ها/, `${readme} must distinguish initial waiting`);
    assert.match(advanced, /--wait-after[^\r\n]*once|--wait-after[^\r\n]*یک‌بار/);
    assert.match(advanced, /main-document selector existence|وجود عنصر در سند اصلی/);
    assert.match(advanced, /--timeout[^\r\n]*timeout.*warn.*continues|--timeout[^\r\n]*پایان.*هشدار.*ادامه/);
    assert.match(advanced, /Read-only.*exploration-only.*do not wait|فقط‌خواندنی.*فقط.*--explore.*انتظار نمی‌مانند/);
    assert.match(advanced, /Document\/URL changes stop the wait|تغییر سند یا URL انتظار را متوقف می‌کند/);
  }
});

test('storage entry points distinguish default metadata from opt-in values', () => {
  for (const [file, prefix] of [
    ['skills/agents-eye/SKILL.md', '- `storage`:'],
    ['skills/agents-eye/references/cli-reference.md', '| `--storage`'],
  ]) {
    const entry = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      .split(/\r?\n/).find((line) => line.startsWith(prefix));
    assert.ok(entry, `${file} must describe storage collection`);
    const defaults = entry.match(/\bdefault\b[^.\r\n]*/i)?.[0];
    assert.ok(defaults, `${file} must disclose default storage metadata`);
    for (const field of ['keys', 'counts', 'lengths']) {
      assert.match(defaults, new RegExp(`\\b${field}\\b`, 'i'), `${file} must disclose default ${field}`);
    }
    assert.match(defaults, /values[^.]*mask|mask[^.]*values/i, `${file} must distinguish masked values from empty storage`);
    assert.match(entry, /(?:opts? into|opt-in)[^.]*values[^.]*redact/i, `${file} must explain opt-in values remain subject to redaction`);
  }
});

test('profile/privacy workflow docs let users choose shared login, retained evidence or a private check', () => {
  const guideName = 'browser-profiles-and-retention.md';
  const entryFiles = ['skills/agents-eye/SKILL.md', 'README.md', 'README.fa.md', 'AGENTS.md', 'skills/agents-eye/references/cli-reference.md', 'skills/agents-eye/references/security-model.md'];
  for (const file of entryFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const flag of ['--managed', '--private', '--incognito']) {
      assert.ok(content.includes(flag), `${file} must expose the ${flag} workflow`);
    }
    assert.ok(content.includes(guideName), `${file} must link the packaged browser/profile retention guide`);
    assert.doesNotMatch(content, /(?:by default[^\r\n]*|default[^\r\n]*to )`\.agentsEye\/runs\//i, `${file} must not advertise workspace-default storage`);
  }
  for (const file of ['skills/agents-eye/SKILL.md', 'README.md', 'README.fa.md', 'skills/agents-eye/references/cli-reference.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.ok(content.includes('node agentsEye.mjs runs'), `${file} must make exact retained run IDs discoverable`);
  }

  const guide = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references', guideName), 'utf8');
  for (const [behavior, pattern] of [
    ['native consent rather than forced personal startup', /closed[^\r\n]*personal browsers[^\r\n]*not forcibly launched/i],
    ['Chrome native opt-in', /Chrome[^\r\n]*144/],
    ['native approval', /native[^\r\n]*approv/i],
    ['loopback browser WebSocket discovery', /loopback[^\r\n]*browser WebSocket/i],
    ['new, not reused, tab', /new background tab[^\r\n]*not[^\r\n]*existing/i],
    ['default context is not a foreground-profile promise', /default context[^\r\n]*not[^\r\n]*foreground/i],
    ['shared login is not existing tab state', /cookies[^\r\n]*localStorage[^\r\n]*not[^\r\n]*sessionStorage/i],
    ['managed headless closes but retains its profile', /headless[^\r\n]*gracefully closed[^\r\n]*profile[^\r\n]*kept/i],
    ['headed managed login remains available', /--managed --headed[^\r\n]*left running/i],
    ['cleanup never deletes browser state', /clean[^\r\n]*never[^\r\n]*browser profiles/i],
    ['private exports are rejected', /--out[^\r\n]*--screenshot[^\r\n]*rejected[^\r\n]*--allow-outside-cwd/i],
    ['private reports cannot be queried later', /private[^\r\n]*not queryable after exit/i],
    ['cleanup covers catchable signals', /catchable signals[^\r\n]*best-effort cleanup/i],
    ['deletion is not secure erasure', /not secure erasure/i],
    ['forced exits can leave data', /forced exits[^\r\n]*can leave/i],
    ['legacy data is not migrated or retrospectively deleted', /no migration[^\r\n]*retrospective deletion/i],
  ]) assert.match(guide, pattern, `Guide must explain ${behavior}`);
  for (const term of [
    'DevToolsActivePort', 'chrome://inspect/#remote-debugging', 'Chrome 136',
    '%LOCALAPPDATA%\\agentsEye', '~/Library/Application Support/agentsEye',
    '$XDG_DATA_HOME/agentsEye', '~/.local/share/agentsEye', 'AGENTSEYE_DATA_DIR',
    'profiles/<profileId>/browser', 'profiles/<profileId>/sessions/', 'inspection.lock',
    '--private --cdp', 'sessionStorage', 'stdout', 'transcripts',
  ]) assert.ok(guide.includes(term), `Guide must explain ${term}`);
  assert.deepEqual(checkLinks(path.join(REPO_ROOT, 'skills/agents-eye/references', guideName)), []);

  const schema = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/schema-reference.md'), 'utf8');
  for (const field of ['profileId', 'sessionId', 'createdAt', 'retention', 'browserMode', 'profileDirectory', 'temporaryDirectory']) {
    assert.ok(schema.includes(field), `Schema must document additive ${field} metadata`);
  }
});

test('profile policy docs reject mode mixing and disclose incomplete cleanup', () => {
  const guideName = 'skills/agents-eye/references/browser-profiles-and-retention.md';
  for (const file of ['skills/agents-eye/SKILL.md', 'README.md', 'README.fa.md', 'AGENTS.md', 'skills/agents-eye/references/cli-reference.md', guideName]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const policy = content.split(/\r?\n/).find(line => /inspection-only|فقط برای بررسی/.test(line));
    assert.ok(policy, `${file} must mark browser mode flags as inspection-only`);
    for (const term of ['--managed', '--private', '--incognito', 'runs', 'show', 'diff', 'clean']) {
      assert.ok(policy.includes(term), `${file} must explain saved-command rejection for ${term}`);
    }
    assert.match(policy, /reject|رد می‌شوند/, `${file} must reject mode flags on saved-report commands`);
  }

  const guide = fs.readFileSync(path.join(REPO_ROOT, guideName), 'utf8');
  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  for (const [name, content] of [['Retention guide', guide], ['CLI reference', cli]]) {
    assert.match(content, /--managed[^\r\n]*incompatible with[^\r\n]*--private[^\r\n]*--incognito[^\r\n]*--cdp/i,
      `${name} must disclose incompatible browser modes`);
  }
  assert.match(guide, /--private[^\r\n]*--temp[^\r\n]*--ephemeral[^\r\n]*allowed/i);
  assert.match(guide, /unconfirmed cleanup[^\r\n]*stops[^\r\n]*fallback[^\r\n]*relaunch/i);
  assert.match(guide, /(?:lost|disconnected)[^\r\n]*allocations[^\r\n]*can leave[^\r\n]*tabs/i);
  assert.match(guide, /Cleanup incomplete[^\r\n]*target ID/i);
  assert.match(cli, /failure paths[^\r\n]*reasons[^\r\n]*exit[^\r\n]*`1`/i);

  for (const file of ['README.md', 'AGENTS.md', guideName, 'skills/agents-eye/references/cli-reference.md', 'skills/agents-eye/references/security-model.md', 'skills/agents-eye/references/schema-reference.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.doesNotMatch(content, /\bcomplete (?:best-effort )?cleanup\b|\bcounts? actual (?:deletions|removed report directories)\b/i,
      `${file} must not promise complete cleanup or exact deletion counts`);
    assert.match(content, /concurrent[^\r\n]*overcount/i, `${file} must qualify cleanup counts under concurrency`);
  }
  const persian = fs.readFileSync(path.join(REPO_ROOT, 'README.fa.md'), 'utf8');
  assert.doesNotMatch(persian, /شمارنده[^\r\n]*واقعاً حذف‌شده/);
  assert.match(persian, /پاکسازی هم‌زمان[^\r\n]*بیشتر/);
});

test('output entry points explain preview caps and JSON recovery', () => {
  const help = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist/agentsEye.mjs'), '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(help.status, 0, help.stderr);
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'), 'utf8');
  assert.ok(skill.includes('--no-max-output'), 'SKILL.md must explain uncapped query recovery');
  assert.match(skill, /saved JSON/i, 'SKILL.md must offer saved JSON as a recovery');
  for (const [name, content] of [
    ['CLI reference', fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8')],
    ['CLI --help', help.stdout],
  ]) {
    assert.match(content, /--max-output[^\r\n]*prefix/i, `${name} must identify the capped prefix`);
    assert.match(content, /hint[^\r\n]*framing[^\r\n]*extra/i, `${name} must disclose output overhead`);
    assert.match(content, /truncated JSON[^\r\n]*(?:valid envelope|envelope)/i, `${name} must document truncation envelope`);
    assert.match(content, /(?:boundaries|framing)[^\r\n]*not raw JSON/i, `${name} must distinguish textual framing`);
    assert.ok(content.includes('--no-max-output'), `${name} must explain uncapped query recovery`);
    assert.match(content, /saved JSON/i, `${name} must offer saved JSON as a recovery`);
  }
});

test('skill works when SKILL.md, agentsEye.mjs and references/ are copied alone to a temp folder', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentseye-standalone-skill-'));
  try {
    fs.copyFileSync(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'), path.join(tmpDir, 'SKILL.md'));
    fs.copyFileSync(path.join(REPO_ROOT, 'skills/agents-eye/agentsEye.mjs'), path.join(tmpDir, 'agentsEye.mjs'));
    fs.cpSync(path.join(REPO_ROOT, 'skills/agents-eye/references'), path.join(tmpDir, 'references'), { recursive: true });

    assert.deepEqual(
      checkLinks(path.join(tmpDir, 'SKILL.md')),
      [],
      'Standalone SKILL.md links must resolve inside isolated skill folder',
    );
    assert.deepEqual(
      checkLinks(path.join(tmpDir, 'references/schema-reference.md')),
      [],
      'Standalone schema references must not depend on development-only files',
    );

    const res = spawnSync(process.execPath, [path.join(tmpDir, 'agentsEye.mjs'), '--help'], {
      cwd: tmpDir,
      encoding: 'utf8',
    });

    assert.equal(res.status, 0, `Isolated agentsEye.mjs --help should exit with 0, got ${res.status}`);
    assert.match(res.stdout, new RegExp(`${TOOL_NAME} v${TOOL_VERSION.replace(/\./g, '\\.')}`));
    assert.doesNotMatch(res.stdout, /npx/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SSOT: version in package.json, CLI flags, badges, and docs matches TOOL_VERSION', () => {
  // 1. package.json consistency
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(
    pkg.version,
    TOOL_VERSION,
    `package.json version (${pkg.version}) must match TOOL_VERSION (${TOOL_VERSION})`
  );
  assert.equal(
    pkg.name,
    TOOL_NAME.toLowerCase(),
    `package.json name (${pkg.name}) must match TOOL_NAME.toLowerCase() (${TOOL_NAME.toLowerCase()})`
  );

  // 2. CLI --version and -V stdout consistency
  const binPath = path.join(REPO_ROOT, 'dist/agentsEye.mjs');
  const resLong = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' });
  assert.equal(resLong.status, 0, '--version should exit 0');
  assert.equal(
    resLong.stdout.trim(),
    `${TOOL_NAME} ${TOOL_VERSION}`,
    `--version stdout should output "${TOOL_NAME} ${TOOL_VERSION}"`
  );

  const resShort = spawnSync(process.execPath, [binPath, '-V'], { encoding: 'utf8' });
  assert.equal(resShort.status, 0, '-V should exit 0');
  assert.equal(
    resShort.stdout.trim(),
    `${TOOL_NAME} ${TOOL_VERSION}`,
    `-V stdout should output "${TOOL_NAME} ${TOOL_VERSION}"`
  );

  // 3. CLI --help header line consistency
  const resHelp = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
  assert.equal(resHelp.status, 0, '--help should exit 0');
  assert.match(
    resHelp.stdout,
    new RegExp(`^${TOOL_NAME} v${TOOL_VERSION.replace(/\./g, '\\.')}\\b`, 'm'),
    `--help header must match "${TOOL_NAME} v${TOOL_VERSION}"`
  );

  // 4. README badges consistency (English and Persian)
  for (const readme of ['README.md', 'README.fa.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readme), 'utf8');
    const match = content.match(/badge\/version-([^-\s)]+)-blue\.svg/);
    assert.ok(match, `${readme} must contain a version shield badge`);
    assert.equal(
      match[1],
      TOOL_VERSION,
      `${readme} badge version (${match[1]}) must match TOOL_VERSION (${TOOL_VERSION})`
    );
  }

  // 5. AGENTS.md project header consistency
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  const projectMatch = agentsMd.match(/> \*\*Project\*\*:\s*`agentsEye`\s*v([^\s]+)/);
  assert.ok(projectMatch, 'AGENTS.md must contain project header with version');
  assert.equal(
    projectMatch[1],
    TOOL_VERSION,
    `AGENTS.md project header (${projectMatch[1]}) must match TOOL_VERSION (${TOOL_VERSION})`
  );
});

test('interactive refs guide documents the exact common safety skip reasons', () => {
  const guide = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/interactive-refs-guide.md'), 'utf8');
  for (const target of [{ navigation: true }, { submission: true }, { name: 'Delete account' }]) {
    const reason = interactionSafety({ connected: true, visible: true, ...target });
    assert.ok(guide.includes(`- \`${reason}\``), `Guide is missing the exact skip reason: ${reason}`);
  }
});

test('interactive refs guide summary example matches public minimalSummary output', () => {
  const guide = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/interactive-refs-guide.md'), 'utf8');
  const example = JSON.parse(guide.match(/```json\s+([\s\S]*?)```/)[1]);
  const report = {
    ok: true,
    target: { requestedUrl: 'https://example.com/' },
    interactive: {
      items: [
        {
          ref: '@e1', tag: 'button', role: 'button', accessibleName: 'Open Navigation',
          name: 'Fallback label', smallTouchTarget: true,
          rect: {
            viewport: { top: 12, right: 56, bottom: 52, left: 16, width: 40, height: 40 },
            document: { top: 12, right: 56, bottom: 52, left: 16, width: 40, height: 40 },
          },
        },
        { ref: '@e2', tag: 'input', type: 'text', name: 'Search query' },
        { ref: '@e3', tag: 'a', role: 'link', name: 'Pricing', href: 'https://example.com/pricing' },
      ],
    },
  };
  const summary = JSON.parse(JSON.stringify(minimalSummary(report)));
  assert.deepEqual(example.interactive, summary.interactive);
});

test('CLI reference and agent manual document interactive focus and requested flag effects', () => {
  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  const agents = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  const slices = cli.split('## 4. Output Slices')[1].split('## 5.')[0];
  assert.ok(slices.includes('`interactive`'), 'Output slices table must include interactive');
  assert.match(agents, /Slices available:[^\r\n]*`interactive`/);
  for (const [flag, effect] of [
    ['--depth', /Integer.*0.*100.*compact interactive tree display.*not DOM traversal/i],
    ['--no-max-output', /Disables stdout serialization.*Does not remove summary sampling or collection limits/i],
    ['--browser-arg', /Repeatable.*newly launched Chromium.*No effect with `--cdp`/i],
  ]) {
    const row = cli.split(/\r?\n/).find((line) => line.startsWith(`| \`${flag}\``));
    assert.ok(row, `CLI flag table is missing ${flag}`);
    assert.match(row, effect, `${flag} must explain its effect and limitations`);
    assert.ok(agents.includes(`\`${flag}`), `Agent manual is missing ${flag}`);
  }
});

test('schema reference documents current telemetry fields and rectangle shapes', () => {
  const schema = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/schema-reference.md'), 'utf8');
  const fields = (block) => [...block.matchAll(/\b(\w+)\s*:/g)].map(([, name]) => name).sort();
  const coordinates = ['bottom', 'height', 'left', 'right', 'top', 'width'];
  for (const [section, expected, obsolete] of [
    [
      'metrics',
      [
        'innerWidth', 'innerHeight', 'documentClientWidth', 'documentClientHeight',
        'documentScrollWidth', 'documentScrollHeight',
      ],
      ['scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight'],
    ],
    [
      'scrollLock',
      ['htmlOverflowX', 'htmlOverflowY', 'bodyOverflowX', 'bodyOverflowY', 'locked', 'trapRisk'],
      ['overflowY', 'position', 'contentHeight', 'viewportHeight'],
    ],
    [
      'stats',
      ['nodes', 'elementNodes', 'textNodes', 'visibleElements', 'hiddenElements', 'maxDepthReached'],
      ['totalNodes', 'maxDepth', 'textBytes'],
    ],
  ]) {
    const block = schema.match(new RegExp(`\\b${section}:\\s*\\{([^{}]*)`))[1];
    const actual = fields(block);
    for (const name of expected) assert.ok(actual.includes(name), `${section} is missing ${name}`);
    for (const name of obsolete) assert.ok(!actual.includes(name), `${section} still documents obsolete ${name}`);
  }
  for (const name of ['documentClientWidth', 'documentClientHeight', 'documentScrollWidth', 'documentScrollHeight']) {
    assert.ok(new RegExp(`${name}:\\s*number\\s*\\|\\s*null`).test(schema), `${name} must allow null`);
  }
  const overflowRect = schema.match(/overflowElements:\s*Array<\{[^{}]*rect:\s*\{([^{}]*)\}/)?.[1];
  assert.ok(overflowRect, 'Overflow findings must document a flat viewport rectangle');
  assert.deepEqual(fields(overflowRect), coordinates);
  const interactive = schema.match(/export interface InteractiveItem\s*\{([\s\S]*?)^\}/m)?.[1];
  const headings = schema.match(/\bheadings:\s*\{[\s\S]*?items:\s*Array<\{([\s\S]*?)\}>;/)?.[1];
  for (const [name, block] of [['InteractiveItem', interactive], ['headings.items', headings]]) {
    assert.ok(block, `${name} definition is missing`);
    const rect = block.match(/\brect\??:\s*\{\s*viewport:\s*\{([^{}]*)\};\s*document:\s*\{([^{}]*)\};\s*\}(?:\s*\|\s*null)?/);
    assert.ok(rect, `${name}.rect must document both coordinate spaces`);
    assert.deepEqual(fields(rect[1]), coordinates);
    assert.deepEqual(fields(rect[2]), coordinates);
    if (name === 'headings.items') assert.match(rect[0], /\}\s*\|\s*null$/);
  }
  const diffSchema = schema.split('export interface DiffReport')[1];
  for (const name of ['before', 'after']) {
    const box = diffSchema.match(new RegExp(`\\b${name}:\\s*\\{([^{}]*)\\}`))[1];
    assert.deepEqual(fields(box), coordinates);
  }
});

test('CLI and security references distinguish SSRF policy rejection from DNS failure', async () => {
  await assert.rejects(
    () => validateResolvedTargetUrl('http://169.254.169.254/'),
    { name: 'UsageError', exitCode: 2 },
  );
  await assert.rejects(
    () => validateResolvedTargetUrl('https://example.test/', {
      lookup: async () => { throw new Error('DNS unavailable'); },
    }),
    { name: 'InspectorError', code: 'DNS_LOOKUP_FAILED', exitCode: 1 },
  );
  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  const runtime = cli.split(/\r?\n/).find((line) => line.startsWith('| **`1`**'));
  const usage = cli.split(/\r?\n/).find((line) => line.startsWith('| **`2`**'));
  assert.ok(
    runtime?.includes('`InspectorError`') && runtime.includes('DNS'),
    'Exit 1 must describe DNS operational InspectorError failures',
  );
  assert.ok(
    usage?.includes('`UsageError`') && /preflight.*SSRF/i.test(usage),
    'Exit 2 must include preflight SSRF UsageError',
  );
  const runtimeBranch = cli.split(/\r?\n/).find((line) => /--\s*"1"\s*-->/.test(line));
  const usageBranch = cli.split(/\r?\n/).find((line) => /--\s*"2"\s*-->/.test(line));
  assert.ok(
    runtimeBranch?.includes('InspectorError') && runtimeBranch.includes('DNS'),
    'CLI diagram must classify DNS failures as InspectorError / exit 1',
  );
  assert.ok(
    usageBranch?.includes('UsageError') && usageBranch.includes('SSRF'),
    'CLI diagram must classify preflight SSRF rejection as UsageError / exit 2',
  );
  const security = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/security-model.md'), 'utf8');
  const blockedBranch = security.split(/\r?\n/).find((line) => line.includes('|Blocked IP / Metadata|'));
  assert.ok(
    blockedBranch?.includes('UsageError') && /\b2\b/.test(blockedBranch),
    'Security diagram must report UsageError / exit 2',
  );
  const dns = security.split('### A. Preflight DNS')[1].split('### B.')[0];
  const prohibited = security.split('### B. Prohibited IP')[1].split('| Category')[0];
  assert.ok(
    dns.includes('`InspectorError`') && dns.includes('exit code `1`'),
    'DNS failures must remain runtime errors even during preflight',
  );
  assert.ok(
    prohibited.includes('`UsageError`') && prohibited.includes('exit code `2`'),
    'Blocked metadata addresses must be documented as usage errors',
  );
});

test('interactive refs guide blacklist examples are blocked by public interactionSafety', () => {
  const guide = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/interactive-refs-guide.md'), 'utf8');
  const rows = guide.split(/\r?\n/).filter((line) => /^- \*\*(?:English|Persian)\*\*:/.test(line));
  assert.equal(rows.length, 2, 'Guide must list English and Persian blacklist examples');
  for (const row of rows) {
    const examples = [...row.matchAll(/`([^`]+)`/g)];
    assert.ok(examples.length, 'Each blacklist row must include examples');
    for (const [, name] of examples) {
      assert.equal(
        interactionSafety({ connected: true, visible: true, name }),
        'Potentially destructive action blocked by text safety policy',
        `Guide claims "${name}" is blocked by the keyword policy`,
      );
    }
  }
});

test('security docs distinguish blocked metadata from allowed private and IPv6 targets', async () => {
  for (const url of ['http://10.0.0.1/', 'http://[fe80::1]/', 'http://[::ffff:192.168.1.1]/']) {
    await assert.doesNotReject(
      () => validateResolvedTargetUrl(url),
      `${url} is allowed by target preflight`,
    );
  }
  const security = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/security-model.md'), 'utf8');
  const prohibited = security.split('### B. Prohibited IP')[1].split('### C.')[0];
  assert.doesNotMatch(prohibited, /fe80::\/10/, 'IPv6 link-local is not a prohibited target range');
  for (const file of ['skills/agents-eye/references/security-model.md', 'AGENTS.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.match(
      content,
      /private and loopback targets[^\r\n]*allowed/i,
      `${file} must describe allowed development targets`,
    );
    assert.match(
      content,
      /not blanket-block[^\r\n]*IPv6 link-local[^\r\n]*non-metadata IPv4-mapped IPv6/i,
      `${file} must distinguish allowed IPv6 targets from blocked metadata`,
    );
  }
});

test('CLI header reference distinguishes same-origin assets from cross-origin requests', () => {
  const cli = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  const header = cli.split(/\r?\n/).find((line) => line.startsWith('| `--header`'));
  assert.ok(header, 'CLI reference must document custom headers');
  assert.match(header, /same-origin assets/i);
  assert.match(header, /matching header names are stripped on cross-origin requests/i);
});


test('SKILL.md reference links stay one level deep and resolve to real heading anchors', () => {
  const skillPath = path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md');
  const skill = fs.readFileSync(skillPath, 'utf8');
  const slugCache = new Map();
  for (const [, rawTarget] of skill.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const target = rawTarget.trim();
    if (target.startsWith('http://') || target.startsWith('https://')) continue;
    assert.match(
      target,
      /^references\/[a-z0-9-]+\.md(?:#[a-z0-9-]+)?$/,
      `SKILL.md link must stay one level deep under references/: ${target}`,
    );
    const [relFile, anchor] = target.split('#');
    const absFile = path.join(REPO_ROOT, 'skills/agents-eye', relFile);
    assert.ok(fs.existsSync(absFile), `Missing target file for SKILL.md link: ${target}`);
    if (anchor) {
      if (!slugCache.has(absFile)) {
        slugCache.set(absFile, extractHeadingSlugs(fs.readFileSync(absFile, 'utf8')));
      }
      assert.ok(slugCache.get(absFile).has(anchor), `Broken #anchor in SKILL.md: ${target}`);
    }
  }
});

test('reference files exceeding 100 lines include a top-of-file TOC with valid anchors', () => {
  const refsDir = path.join(REPO_ROOT, 'skills/agents-eye/references');
  for (const entry of fs.readdirSync(refsDir).filter((f) => f.endsWith('.md'))) {
    const filePath = path.join(refsDir, entry);
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    if (lines.length <= 100) continue;
    const head = lines.slice(0, 30).join('\n');
    assert.match(head, /^## Contents$/m, `${entry} (>100 lines) must have a ## Contents TOC in the first 30 lines`);
    const tocSection = content.split(/^## Contents$/m)[1]?.split(/^---$/m)[0] || '';
    const anchors = [...tocSection.matchAll(/\]\(#([^)]+)\)/g)].map(([, a]) => a);
    assert.ok(anchors.length > 0, `${entry} ## Contents TOC must include section #anchor links`);
    const slugs = extractHeadingSlugs(content);
    for (const anchor of anchors) {
      assert.ok(slugs.has(anchor), `Broken TOC #anchor in ${entry}: #${anchor}`);
    }
  }
});

test('CLI --help flags match cli-reference.md and skill bundle reports TOOL_VERSION', () => {
  const help = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist/agentsEye.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  const cliRef = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/references/cli-reference.md'), 'utf8');
  const helpFlags = [...new Set(help.stdout.match(/--[a-z][a-z0-9-]*/g) || [])].sort();
  const missing = helpFlags.filter((flag) => !cliRef.includes(flag));
  assert.deepEqual(missing, [], `Flags in --help missing from cli-reference.md: ${missing.join(', ')}`);

  const skillBin = path.join(REPO_ROOT, 'skills/agents-eye/agentsEye.mjs');
  const ver = spawnSync(process.execPath, [skillBin, '--version'], { encoding: 'utf8' });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), `${TOOL_NAME} ${TOOL_VERSION}`);
});

test('SKILL.md preserves Snyk W007 and W012 compliance', () => {
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills/agents-eye/SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /--header\s+["'][^"']+["']/, 'SKILL.md must not include raw --header credential examples (Snyk W007)');
  assert.doesNotMatch(skill, /github\.com\/[^\s)]+\/releases/i, 'SKILL.md must not include GitHub release download URLs (Snyk W012)');
});
