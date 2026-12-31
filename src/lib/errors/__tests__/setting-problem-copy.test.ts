import { describe, expect, it } from 'bun:test';
import { SETTING_PROBLEM_COPY, SETTING_PROBLEMS_HEADING } from '@/lib/errors/setting-problem-copy';

describe('the texts about a setting that cannot work', () => {
  it('has a heading', () => {
    expect(SETTING_PROBLEMS_HEADING).toBe('Homelab Manager cannot start yet');
  });

  it('names a wrong key', () => {
    expect(SETTING_PROBLEM_COPY.invalidMasterKey('MASTER_KEY_v2')).toBe(
      '`MASTER_KEY_v2` is not a valid key. If this is a new install, create one with `openssl rand -base64 32`, put it in `.env` and run `docker compose up -d`. If you already used the app, put your old key back, because saved secrets can only be read with it.',
    );
  });

  it('names the setting of a key file the app cannot read', () => {
    expect(SETTING_PROBLEM_COPY.unreadableMasterKeyFile('MASTER_KEY_FILE')).toBe(
      'The app cannot read the file set in `MASTER_KEY_FILE`. Check that the file exists, that it is mounted at that path in the `web` and `worker` containers, and that they have permission to read it. Then run `docker compose up -d --force-recreate`.',
    );
  });

  it('names the setting of a wrong key file', () => {
    expect(SETTING_PROBLEM_COPY.invalidMasterKeyFile('MASTER_KEY_FILE')).toBe(
      'The file set in `MASTER_KEY_FILE` has no valid key. If this is a new install, create a key with `openssl rand -base64 32` and save it in that file. If you already used the app, put the old file back, because saved secrets can only be read with that key. Then run `docker compose up -d --force-recreate`.',
    );
  });

  it.each([
    [['OIDC_CLIENT_ID'], '`OIDC_CLIENT_ID`. Add it'],
    [['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_REDIRECT_URI'], '`OIDC_ISSUER_URL`, `OIDC_CLIENT_ID` and `OIDC_REDIRECT_URI`. Add them'],
  ])('lists the missing sign-in settings %p', (names, listedAndAdvice) => {
    expect(SETTING_PROBLEM_COPY.missingSignInSettings(names)).toBe(
      `Sign-in is not set up. Missing in \`.env\`: ${listedAndAdvice}, or set \`AUTH_DISABLED=true\` to use the app without sign-in on a network you trust. Then run \`docker compose up -d\`.`,
    );
  });

  it('names an address without http:// or https://', () => {
    expect(SETTING_PROBLEM_COPY.addressWithoutHttp('OIDC_REDIRECT_URI')).toBe(
      '`OIDC_REDIRECT_URI` must start with http:// or https://. Correct it in `.env`, then run `docker compose up -d`.',
    );
  });

  it('explains an unknown AUTH_DISABLED', () => {
    expect(SETTING_PROBLEM_COPY.unknownAuthDisabled).toBe(
      '`AUTH_DISABLED` has a value the app does not know. Use `true` to turn sign-in off, or `false` to keep it on. Correct it in `.env`, then run `docker compose up -d`.',
    );
  });

  it('explains a wrong session length and an empty role group', () => {
    expect(SETTING_PROBLEM_COPY.invalidSessionTtl).toBe(
      '`SESSION_TTL_HOURS` must be a whole number of hours, 1 or more. Correct it in `.env`, then run `docker compose up -d`.',
    );
    expect(SETTING_PROBLEM_COPY.emptyRoleGroup('OIDC_ROLE_ADMIN')).toBe(
      '`OIDC_ROLE_ADMIN` is empty. Enter the name of a group from your sign-in provider. Correct it in `.env`, then run `docker compose up -d`.',
    );
  });
});
