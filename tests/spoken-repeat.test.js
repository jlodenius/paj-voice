import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/extension.js';

const answerText = 'The check passed.';
const speak = f => f.frames.filter(frame => frame.type === 'speak');
const repeats = f => speak(f).filter(frame => frame.key === 'repeat').map(frame => frame.text);

function utter(f, id, text) {
  f.audio({ type: 'addressed', id });
  f.audio({ type: 'utterance', id, text });
}

async function arm(t, ready = {}) {
  const f = fixture();
  t.after(() => f.command('off'));
  await f.command('on');
  f.audio({ type: 'ready', ...ready });
  return f;
}

async function toolSpeech(f, name, purpose, text) {
  const { details } = await f.tools.get('voice_speak').execute(name, {
    ...f.controller.state(), purpose, text,
  });
  assert.equal(details.status, 'queued');
  return details.id;
}

function drain(f, id) {
  f.audio({ type: 'speech_start', id });
  f.audio({ type: 'speech_end', id, completed: true });
}

test('a spoken repeat plays a concise automatic answer without a model turn, receipt or auto replay', async t => {
  const f = await arm(t);
  utter(f, 'request', 'Did the check pass?');
  await f.event('before_agent_start', { messageType: 'user' });
  await f.event('agent_start');
  await f.event('context', { messages: [{ role: 'user', content: f.messages[0][0] }] });
  await f.event('message_end', {
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: answerText }] },
  });
  await f.event('agent_settled');
  f.idle();
  assert.equal(speak(f).at(-1).text, answerText);
  drain(f, speak(f).at(-1).id);
  assert.deepEqual(repeats(f), []);
  const before = speak(f).length;
  const run = f.controller.turn();
  utter(f, 'repeat-one', '  REPEAT?!  ');
  f.audio({ type: 'utterance', id: 'repeat-one', text: 'repeat' });
  assert.deepEqual(repeats(f), [answerText]);
  assert.equal(speak(f).length, before + 1);
  assert.equal(f.messages.length, 1);
  assert.equal(f.controller.turn(), run);
  assert.equal(f.controller.state().processing, false);
  drain(f, speak(f).at(-1).id);
  utter(f, 'repeat-two', 'Repeat that.');
  assert.deepEqual(repeats(f), [answerText, answerText]);
  assert.equal(f.messages.length, 1);
});

test('only an answer handed to audio is eligible, including one interrupted before drain', async t => {
  const f = await arm(t);
  const queued = await toolSpeech(f, 'queued', 'answer', 'This never reached audio.');
  utter(f, 'before-start', 'repeat');
  assert.deepEqual(repeats(f), ['There is no spoken answer to repeat.']);
  drain(f, queued); // Late acknowledgements for canceled jobs must not populate the slot.
  const handedOff = await toolSpeech(f, 'handed-off', 'answer', answerText);
  f.audio({ type: 'speech_start', id: handedOff });
  utter(f, 'interrupt', 'repeat');
  assert.deepEqual(repeats(f), ['There is no spoken answer to repeat.', answerText]);
  const next = await toolSpeech(f, 'next-answer', 'answer', 'The second check passed.');
  drain(f, next);
  utter(f, 'most-recent', 'Repeat.');
  assert.equal(repeats(f).at(-1), 'The second check passed.');
  assert.equal(f.messages.length, 0);
});

test('inbox speech, progress and receipts do not replace the eligible answer', async t => {
  const f = await arm(t);
  drain(f, await toolSpeech(f, 'answer', 'answer', answerText));
  drain(f, await toolSpeech(f, 'progress', 'progress', 'I am checking.'));
  drain(f, await toolSpeech(f, 'inbox', 'inbox-summary', 'A worker has an update.'));
  utter(f, 'ordinary', 'What is next?');
  drain(f, speak(f).at(-1).id); // Receipt
  utter(f, 'repeat', 'Repeat.');
  assert.deepEqual(repeats(f), [answerText]);
  assert.equal(f.messages.length, 1);
});

test('repeat matching is voice-only and whole-utterance; other speech is submitted unchanged', async t => {
  const f = await arm(t);
  assert.equal(await f.event('input', { text: 'repeat', source: 'interactive' }), undefined);
  assert.deepEqual(repeats(f), []);
  for (const [index, text] of ['Repeat that line.', 'Say that again.', 'Please repeat.', 'Please repeat the command.', 'I said “repeat that”.', 'Repeat, repeat.', 'Do not repeat.'].entries()) {
    f.idle();
    await f.event('agent_start');
    utter(f, `ordinary-${index}`, text);
    assert.equal(f.messages.at(-1)[0].split('\n')[1], text);
  }
  assert.deepEqual(repeats(f), []);
  assert.equal(f.messages.length, 7);
});

test('saved repeat phrases replace defaults and reload without restarting audio', async t => {
  let prefs = { repeatPhrases: ['Read back'] };
  const f = fixture({ loadConfig: () => prefs });
  t.after(() => f.command('off'));
  await f.command('on');
  f.audio({ type: 'ready' });
  drain(f, await toolSpeech(f, 'answer', 'answer', answerText));
  utter(f, 'custom', ' READ   BACK? ');
  assert.deepEqual(repeats(f), [answerText]);
  utter(f, 'default', 'repeat');
  assert.equal(f.messages.length, 1);

  prefs = { repeatPhrases: ['say again'] };
  await f.command('reload');
  assert.equal(f.workers.length, 1);
  utter(f, 'updated', 'Say again!');
  assert.deepEqual(repeats(f), [answerText, answerText]);
  utter(f, 'old', 'read back');
  assert.equal(f.messages.length, 2);

  prefs = { repeatPhrases: [] };
  await f.command('reload');
  assert.equal(f.workers.length, 1);
  utter(f, 'disabled', 'say again');
  assert.equal(f.messages.length, 3);
  assert.deepEqual(repeats(f), [answerText, answerText]);
});

test('review, rejected speech, a terminal prompt and an overtaken onset cannot trigger repeat', async t => {
  const f = await arm(t);
  drain(f, await toolSpeech(f, 'answer', 'answer', answerText));
  f.audio({ type: 'utterance', id: 'unaddressed', text: 'repeat' });
  f.audio({ type: 'addressed', id: 'rejected' });
  f.audio({ type: 'cancelled', id: 'rejected', reason: 'unreliable_speech' });
  f.audio({ type: 'utterance', id: 'rejected', text: 'repeat' });
  f.audio({ type: 'addressed', id: 'overlong' });
  f.audio({ type: 'limit', id: 'overlong' });
  f.audio({ type: 'utterance', id: 'overlong', text: 'repeat' });
  await f.event('ui_prompt_start');
  utter(f, 'during-prompt', 'repeat');
  await f.event('ui_prompt_end');
  f.audio({ type: 'addressed', id: 'older' });
  f.audio({ type: 'addressed', id: 'newer' });
  f.audio({ type: 'cancelled', id: 'newer', reason: 'empty' });
  f.audio({ type: 'utterance', id: 'older', text: 'repeat' });
  f.audio({ type: 'addressed', id: 'before-stop' });
  await f.command('stop');
  f.audio({ type: 'utterance', id: 'before-stop', text: 'repeat' });
  assert.deepEqual(repeats(f), []);
  assert.equal(f.messages.length, 0);
  utter(f, 'after-stop', 'repeat');
  assert.deepEqual(repeats(f), [answerText]);
});

test('speaker protection, microphone pause and re-arm use their normal admission boundaries', async t => {
  const f = await arm(t, { speakerMode: true });
  drain(f, await toolSpeech(f, 'answer', 'answer', answerText));
  f.audio({ type: 'capture_state', listening: false });
  utter(f, 'while-suspended', 'repeat');
  f.audio({ type: 'capture_state', listening: true });
  assert.deepEqual(repeats(f), []);
  utter(f, 'while-listening', 'repeat');
  assert.deepEqual(repeats(f), [answerText]);
  await f.command('pause 10 seconds');
  utter(f, 'while-pausing', 'repeat');
  await f.command('off');
  utter(f, 'while-off', 'repeat');
  assert.deepEqual(repeats(f), [answerText]);
  await f.command('on');
  f.audio({ type: 'ready' });
  utter(f, 'after-rearm', 'repeat');
  assert.deepEqual(repeats(f), [answerText, 'There is no spoken answer to repeat.']);
  assert.equal(f.messages.length, 0);
});

test('repeat never leaks the previous session answer or replays on output recovery', async t => {
  const f = await arm(t);
  drain(f, await toolSpeech(f, 'answer', 'answer', answerText));
  f.audio({ type: 'availability', input: true, output: false });
  utter(f, 'without-output', 'repeat');
  f.audio({ type: 'availability', input: true, output: true });
  assert.deepEqual(repeats(f), []);
  utter(f, 'after-recovery', 'repeat');
  assert.deepEqual(repeats(f), ['There is no spoken answer to repeat.']);
  drain(f, await toolSpeech(f, 'second-answer', 'answer', answerText));
  f.replace();
  utter(f, 'wrong-session', 'repeat');
  assert.deepEqual(repeats(f), ['There is no spoken answer to repeat.']);
  assert.equal(f.messages.length, 0);
});
