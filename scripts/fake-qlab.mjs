#!/usr/bin/env node
// Run the fake QLab on its own, to try the plugin in SoundBase without a Mac
// running QLab. Add a QLab device pointed at this machine's address.
//
//   npm run fake-qlab                    # 127.0.0.1:53000
//   npm run fake-qlab -- --host 0.0.0.0  # reachable from other machines
//   npm run fake-qlab -- --passcode 1234
//
// Type g (GO), s (stop), n (next), b (back) and Return to drive it by hand.

import readline from 'node:readline';
import { startFakeQLab } from '../driver/fake-qlab.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const qlab = await startFakeQLab({
  host: flag('--host', '127.0.0.1'),
  port: Number(flag('--port', 53000)),
  passcode: flag('--passcode', ''),
  cueDurationMs: Number(flag('--cue-ms', 8000)),
});

const show = () => {
  const cue = qlab.state.cues[qlab.state.playhead];
  const running = qlab.state.cues
    .filter((c) => qlab.state.running.has(c.uniqueID))
    .map((c) => c.number);
  process.stdout.write(
    `standby: ${cue ? `${cue.number} ${cue.name}` : '(none)'}   running: ${running.join(', ') || '-'}\n`
  );
};

process.stdout.write(`fake QLab listening on port ${qlab.port}. g/s/n/b + Return.\n`);
show();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const key = line.trim().toLowerCase();
  if (key === 'g') qlab.go();
  else if (key === 's') qlab.stop();
  else if (key === 'n') qlab.next();
  else if (key === 'b') qlab.previous();
  show();
});
