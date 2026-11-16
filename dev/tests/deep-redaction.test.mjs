import test from 'node:test';
import assert from 'node:assert/strict';
import { redactReport } from '../../dist/agentsEye.mjs';

test('deep-redaction: redacts secrets and credentials in string arrays (headingsOutline, warnings, notes)', () => {
  const report = {
    ok: true,
    headingsOutline: [
      'H1: Public Title',
      'H2: Secret sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456',
    ],
    warnings: [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThisSecret',
    ],
    notes: [
      'Safe note',
      'Card: 4111 1111 1111 1111',
    ],
  };

  const redacted = redactReport(report, 'sensitive');
  assert.equal(redacted.ok, true);
  assert.equal(redacted.headingsOutline[0], 'H1: Public Title');
  assert.doesNotMatch(redacted.headingsOutline[1], /sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456/);
  assert.ok(redacted.headingsOutline[1].includes('[REDACTED:KEY]'));

  assert.doesNotMatch(redacted.warnings[0], /doNotLeakThisSecret/);
  assert.ok(redacted.warnings[0].includes('[REDACTED:JWT]'));

  assert.equal(redacted.notes[0], 'Safe note');
  assert.doesNotMatch(redacted.notes[1], /4111 1111 1111 1111/);
  assert.ok(redacted.notes[1].includes('[REDACTED:CARD]'));
});

test('deep-redaction: redacts secrets formatted inside interactiveTreeText', () => {
  const report = {
    interactiveTreeText: '1. Button "Enter token sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456" [ref=@e1]\n2. Link "Safe link"',
  };

  const redacted = redactReport(report, 'sensitive');
  assert.doesNotMatch(redacted.interactiveTreeText, /sk_live_51AbCDeFgHiJkLmNoPqRsTuVwXyZ123456/);
  assert.ok(redacted.interactiveTreeText.includes('[REDACTED:KEY]'));
  assert.ok(redacted.interactiveTreeText.includes('Link "Safe link"'));
});
