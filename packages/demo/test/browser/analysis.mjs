import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../../../../analysis/', import.meta.url));

/** The Python that runs the analysis package. uv installs both, unless it has before. */
export function analysisPython() {
  const script = 'import sys; print(sys.executable)';
  const command = ['run', '--locked', '--no-dev', 'python', '-c', script];
  return execFileSync('uv', command, {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  }).trim();
}
