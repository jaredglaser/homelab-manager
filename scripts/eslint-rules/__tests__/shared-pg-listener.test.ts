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
  ],
  invalid: [
    { name: 'a LISTEN string', code: `await client.query('LISTEN settings_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a lowercase listen', code: `await client.query('  listen settings_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN template', code: 'await client.query(`LISTEN ${channel}`);', errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN after another statement', code: `await client.query('UNLISTEN *; LISTEN deploy_change');`, errors: [{ messageId: 'listen' }] },
    { name: 'a LISTEN held in a variable', code: `const sql = 'LISTEN deploy_change'; await client.query(sql);`, errors: [{ messageId: 'listen' }] },
    { name: 'a notification handler', code: `client.on('notification', (msg) => handle(msg));`, errors: [{ messageId: 'listen' }] },
  ],
});
