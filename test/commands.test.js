import assert from 'node:assert/strict';
import test from 'node:test';

import { CommandRunner, expandCommand, shellQuote } from '../dist/commands.js';
import { parseConfig } from '../dist/config.js';
import { CommandHooks } from '../dist/sensors/sensor-hub.js';
import { silentLog } from './helpers.js';

test('placeholders are quoted, so titles cannot change the command', () => {
  const title = `It's "Here"; rm -rf ~ $(whoami)`;
  assert.equal(expandCommand('say {title} on {player}', { title, player: 'Living Room' }, 'linux'),
    `say 'It'\\''s "Here"; rm -rf ~ $(whoami)' on 'Living Room'`);
  assert.equal(expandCommand('echo {unknown} {library}', {}, 'linux'), `echo {unknown} ''`);
  assert.equal(shellQuote('100%"x"', 'win32'), '"100%%""x"""');
});

test('commands run with the playing item, report output and exit codes, and time out', async () => {
  const runner = new CommandRunner(silentLog, 1000);
  const ok = await runner.run({ id: 'a', name: 'Echo', command: 'printf %s {title}' }, { title: `Bob's "movie"; echo hacked` });
  assert.deepEqual(ok, { code: 0, output: `Bob's "movie"; echo hacked`, timedOut: false });
  const failed = await runner.run({ id: 'b', name: 'Fail', command: 'echo nope >&2; exit 3' }, {});
  assert.equal(failed.code, 3);
  assert.equal(failed.output, 'nope');
  const slow = await runner.run({ id: 'c', name: 'Slow', command: 'sleep 5' }, {});
  assert.equal(slow.timedOut, true);
});

test('commands are off unless enabled; sensors keep their command choices', () => {
  const sensors = [{ id: 's', name: 'Playing', type: 'occupancy', state: 'playing', run: { on: ['dim'], off: ['up'] } }];
  const off = parseConfig({ commands: { enabled: false, list: [{ id: 'dim', name: 'Dim', command: 'true' }] }, sensors }, silentLog);
  assert.deepEqual(off.commands, []);
  const on = parseConfig({ commands: { enabled: true, list: [{ id: 'dim', name: 'Dim', command: 'true' }, { id: 'bad', name: '', command: 'x' }] }, sensors }, silentLog);
  assert.deepEqual(on.commands.map((c) => c.id), ['dim']);
  assert.deepEqual(on.sensors[0].run, { on: ['dim'], off: ['up'], press: [] });
});

test('a sensor\'s commands run in the order of its changes, even when the first is slow to start', async () => {
  const done = [];
  const delays = { on: 50, off: 0, other: 0 };
  const runner = { run: (command) => new Promise((resolve) => setTimeout(() => { done.push(command.id); resolve({ code: 0 }); }, delays[command.id])) };
  const hooks = new CommandHooks([{ id: 'on', name: 'On', command: 'x' }, { id: 'off', name: 'Off', command: 'x' }, { id: 'other', name: 'Other', command: 'x' }], runner);
  const sensor = { id: 's', name: 'Movie', run: { on: ['on'], off: ['off'], press: [] } };
  const another = { id: 't', name: 'Other', run: { on: ['other'], off: [], press: [] } };
  hooks.run(sensor, 'on');
  hooks.run(sensor, 'off');
  hooks.run(another, 'on');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(done, ['other', 'on', 'off'], 'off waits for on; another sensor does not wait');
});
