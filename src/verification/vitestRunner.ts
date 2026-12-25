import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import type { VerificationResult } from '../contracts/types.js';

const require = createRequire(import.meta.url);
export const workspace = process.cwd();

function failureDetails(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [];
  const messages: string[] = [];
  if ('message' in value && typeof value.message === 'string' && value.message) messages.push(value.message);
  if ('failureMessages' in value && Array.isArray(value.failureMessages)) {
    messages.push(...value.failureMessages.filter((m): m is string => typeof m === 'string'));
  }
  const groups: unknown[] = ['testResults' in value ? value.testResults : undefined,
    'assertionResults' in value ? value.assertionResults : undefined];
  for (const children of groups) {
    if (Array.isArray(children)) for (const child of children) messages.push(...failureDetails(child));
  }
  return messages;
}

export const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_TEST_TIMEOUT_MS = 30_000;
const PROCESS_TIMEOUT_MS = 90_000;

export interface VerificationTimeouts { testTimeout?: number; hookTimeout?: number }

export function runProcess(command: string, args: string[], cwd = workspace, timeoutMs = PROCESS_TIMEOUT_MS): Promise<{ code: number; output: string }> {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-200000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      output += `\nProcess exceeded the total timeout of ${timeoutMs} ms.`;
      child.kill();
    }, timeoutMs);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); done({ code: code ?? 1, output }); });
  });
}

/** An isolated config prevents recursive E2E discovery and supports arbitrary output paths. */
export async function runVitest(testFiles: string[], options: VerificationTimeouts = {}): Promise<VerificationResult> {
  if (!testFiles.length) throw new Error('At least one verification test file is required');
  mkdirSync(resolve(workspace, '.vibedebt'), { recursive: true });
  const dir = mkdtempSync(resolve(workspace, '.vibedebt/verify-'));
  try {
    const config = join(dir, 'vitest.config.mjs'), results = join(dir, 'results.json');
    writeFileSync(config, `export default ${JSON.stringify({ root: workspace, test: {
      include: testFiles.map(f => resolve(f).replaceAll('\\', '/')), exclude: [],
      globals: true, environment: 'node', fileParallelism: false,
      testTimeout: options.testTimeout ?? DEFAULT_TEST_TIMEOUT_MS, hookTimeout: options.hookTimeout,
    } })};\n`);
    const vitestBin = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
    // Allow time for setup, a slow test and teardown without overflowing Node's timer.
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, PROCESS_TIMEOUT_MS + (options.testTimeout ?? 0) + 2 * (options.hookTimeout ?? 0));
    const command = await runProcess(process.execPath, [vitestBin, 'run',
      '--config', config, '--reporter=json', '--outputFile', results], workspace, timeoutMs);
    let passed = 0, failed = 0, details = '';
    try {
      const data: unknown = JSON.parse(readFileSync(results, 'utf8'));
      details = failureDetails(data).join('\n').slice(-100000);
      if (typeof data === 'object' && data !== null) {
        if ('numPassedTests' in data && typeof data.numPassedTests === 'number') passed = data.numPassedTests;
        if ('numFailedTests' in data && typeof data.numFailedTests === 'number') failed = data.numFailedTests;
      }
    } catch { /* Missing/malformed results remain a failed verification. */ }
    return { success: command.code === 0 && passed > 0 && failed === 0, passed, failed,
      output: command.output + details + (command.code !== 0 ? `\nExit code: ${command.code}` : '') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function typecheck(): Promise<VerificationResult> {
  const result = await runProcess(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit']);
  return { success: result.code === 0, passed: 0, failed: result.code === 0 ? 0 : 1, output: result.output };
}
