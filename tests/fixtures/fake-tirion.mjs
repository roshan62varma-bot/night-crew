// Stand-in for Tirion in tests. Modes (FAKE_TIRION_MODE): edit | noop | fail | hang | ratelimit.
// FAKE_TIRION_EFFECTS: file that gets one appended line per invocation (mode + env key names).
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setInterval } from 'node:timers';

const mode = process.env.FAKE_TIRION_MODE ?? 'edit';
const effects = process.env.FAKE_TIRION_EFFECTS;

if (effects) {
  fs.appendFileSync(effects, `${JSON.stringify({ mode, env: Object.keys(process.env) })}\n`);
}

function targetFile() {
  const task = fs.readFileSync(path.join(process.cwd(), '.nightcrew-task.md'), 'utf8');
  const match = /File:\s*`([^`]+)`/.exec(task);
  if (!match) throw new Error('no File: line in task');
  return path.join(process.cwd(), match[1]);
}

const completed = '{"outcome":{"status":"completed"},"final_text":"fixed","session_id":"sess_fake"}\n';

switch (mode) {
  case 'edit':
    fs.appendFileSync(targetFile(), '// fixed by fake tirion\n');
    process.stdout.write(completed);
    break;
  case 'noop':
    process.stdout.write(completed);
    break;
  case 'fail':
    process.stdout.write('{"outcome":{"status":"failed"}}\n');
    process.exitCode = 1;
    break;
  case 'ratelimit':
    process.stderr.write(
      'error: provider request failed: GitHub Copilot 429 Too Many Requests: rate limit exceeded, retry after 2h 50m 03s\n',
    );
    process.exitCode = 1;
    break;
  case 'hang':
    // A run killed mid-edit leaves a partial change behind.
    fs.appendFileSync(targetFile(), '// partial edit\n');
    setInterval(() => {}, 1000);
    break;
  default:
    process.stderr.write(`unknown mode ${mode}\n`);
    process.exitCode = 2;
}
