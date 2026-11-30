import { describe, it } from 'bun:test';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { sharedPgListenerRule } from '../shared-pg-listener.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: { parser: tseslint.parser },
});

ruleTester.run('shared-pg-listener', sharedPgListenerRule, {
  valid: [
    { name: 'a NOTIFY', code: `await pool.query("SELECT pg_notify('settings_change', $1)", [key]);` },
    { name: 'a word that only starts with listen', code: `const label = 'Listening again';` },
    { name: 'LISTEN inside other text', code: `const doc = 'Runs after every successful LISTEN';` },
    { name: 'another event', code: `client.on('error', onError);` },
    { name: 'the shared listener', code: `listenWithReconnect({ name, channels: ['settings_change'], connect, onNotification, onListening, signal });` },
    { name: 'prose in sentence case', code: `const label = 'Listen address';` },
    { name: 'prose with more after the word', code: `const hint = 'listen on port 8080';` },
    { name: 'the keyword alone', code: `const isListen = sql.startsWith('LISTEN ');` },
    { name: 'UNLISTEN', code: `await client.query('UNLISTEN settings_change');` },
    { name: 'a handler for another event through once', code: `client.once('end', onEnd);` },
    { name: 'an error message', code: `throw new Error('listen failed');` },
    { name: 'a log line in upper case', code: `console.error('LISTEN failed');` },
    { name: 'a template log line', code: 'console.info(`${svc} listen ${addr}`);' },
    { name: 'a template label', code: 'const line = `${svc} listen ${addr}`;' },
    { name: 'a concatenated label', code: `const line = name + ' listen ' + addr;` },
    { name: 'a LISTEN passed to something other than query', code: `run('LISTEN deploy_change');` },
    { name: 'another event through node:events', code: `await events.once(client, 'end');` },
  ],
  invalid: [
    { name: 'a LISTEN string', code: `await client.query('LISTEN settings_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a lowercase listen', code: `await client.query('  listen settings_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN template', code: 'await client.query(`LISTEN ${channel}`);', errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN after another statement', code: `await client.query('UNLISTEN *; LISTEN deploy_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN held in a variable', code: `const sql = 'LISTEN deploy_change'; await client.query(sql);`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler', code: `client.on('notification', (msg) => handle(msg));`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler through once', code: `client.once('notification', handle);`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler through addListener', code: `client.addListener('notification', handle);`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler through prependListener', code: `client.prependListener('notification', handle);`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler named by a template', code: 'client.on(`notification`, handle);', errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler through a computed member', code: `client['on']('notification', handle);`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN built by concatenation', code: `await client.query('LISTEN' + ' ' + channel);`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN keyword concatenated with its channel', code: `await client.query('LISTEN ' + channel);`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN after a template placeholder', code: 'await client.query(`${prefix}LISTEN deploy_change`);', errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN after a line comment', code: `await client.query('-- resubscribe\\nLISTEN deploy_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN after a block comment', code: `await client.query('/* resubscribe */ LISTEN deploy_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN on a quoted channel with a semicolon', code: `await client.query('LISTEN "Deploy Change";');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN template held in a variable', code: 'const sql = `LISTEN ${channel}`;', errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN held in a variable with a trailing semicolon', code: `const sql = 'LISTEN deploy_change;';`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN in a query config object', code: `await client.query({ text: 'LISTEN deploy_change' });`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN through a computed query member', code: `await client['query']('LISTEN deploy_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification iterator through node:events', code: `for await (const [msg] of events.on(client, 'notification')) handle(msg);`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler through a bare node:events once', code: `const [msg] = await once(client, 'notification');`, errors: [{ messageId: 'listen' }] },
  ],
});
