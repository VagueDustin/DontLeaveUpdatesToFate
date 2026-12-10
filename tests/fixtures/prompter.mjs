// prompter.mjs: a stand-in for a package manager that asks one question and waits for the answer.
//
// It prints the way dnf does: a couple of complete lines, then `Is this ok [y/N]: ` with no newline,
// then blocks reading stdin. Run it with `node prompter.mjs <mode>`:
//
//   plain     the prompt arrives in one write
//   split     the prompt arrives in two writes 50 ms apart
//   progress  a carriage-return progress redraw sits unfinished for 400 ms before the prompt
//   stderr    the prompt is written to stderr
//
// Exit code: 0 for an answer starting with y, 1 for n, 2 for end of input, 3 when nothing arrived
// within 1.5 s (so a test whose stdin is held open with nothing written can never hang).

const mode = process.argv[2] ?? 'plain';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const prompt = 'Is this ok [y/N]: ';

process.stdout.write('Dependencies resolved.\nTotal size of inbound packages is 1 MiB.\n');

if (mode === 'progress') {
  process.stdout.write('Downloading 50%\r');
  await sleep(400);
  process.stdout.write('Downloading 100%\n');
}

if (mode === 'split') {
  process.stdout.write(prompt.slice(0, 8));
  await sleep(50);
  process.stdout.write(prompt.slice(8));
} else if (mode === 'stderr') {
  process.stderr.write(prompt);
} else {
  process.stdout.write(prompt);
}

const timer = setTimeout(() => process.exit(3), 1_500);
let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  const newline = buffered.indexOf('\n');
  if (newline === -1) return;
  clearTimeout(timer);
  const answer = buffered.slice(0, newline).trim().toLowerCase();
  process.stdout.write(answer.startsWith('y') ? 'Complete!\n' : 'Operation aborted.\n');
  process.exit(answer.startsWith('y') ? 0 : 1);
});
process.stdin.on('end', () => {
  clearTimeout(timer);
  process.stdout.write('Operation aborted.\n');
  process.exit(2);
});
