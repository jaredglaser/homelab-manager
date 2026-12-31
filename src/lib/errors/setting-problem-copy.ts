export const SETTING_PROBLEMS_HEADING = 'Homelab Manager cannot start yet';

const CORRECT_IT = 'Correct it in `.env`, then run `docker compose up -d`.';

const nameList = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** What the page and the log say about a setting that cannot work. Text between backticks renders as code. None of these takes a value, because anyone who can reach the server can read them. */
export const SETTING_PROBLEM_COPY = {
  invalidMasterKey: (name: string) =>
    `\`${name}\` is not a valid key. If this is a new install, create one with \`openssl rand -base64 32\`, put it in \`.env\` and run \`docker compose up -d\`. If you already used the app, put your old key back, because saved secrets can only be read with it.`,
  unreadableMasterKeyFile: (name: string) =>
    `The app cannot read the file set in \`${name}\`. Check that the file exists, that it is mounted at that path in the \`web\` and \`worker\` containers, and that they have permission to read it. Then run \`docker compose up -d --force-recreate\`.`,
  invalidMasterKeyFile: (name: string) =>
    `The file set in \`${name}\` has no valid key. If this is a new install, create a key with \`openssl rand -base64 32\` and save it in that file. If you already used the app, put the old file back, because saved secrets can only be read with that key. Then run \`docker compose up -d --force-recreate\`.`,
  missingSignInSettings: (names: string[]) =>
    `Sign-in is not set up. Missing in \`.env\`: ${nameList.format(names.map((name) => `\`${name}\``))}. Add ${names.length === 1 ? 'it' : 'them'}, or set \`AUTH_DISABLED=true\` to use the app without sign-in on a network you trust. Then run \`docker compose up -d\`.`,
  addressWithoutHttp: (name: string) => `\`${name}\` must start with http:// or https://. ${CORRECT_IT}`,
  unknownAuthDisabled: `\`AUTH_DISABLED\` has a value the app does not know. Use \`true\` to turn sign-in off, or \`false\` to keep it on. ${CORRECT_IT}`,
  invalidSessionTtl: `\`SESSION_TTL_HOURS\` must be a whole number of hours, 1 or more. ${CORRECT_IT}`,
  emptyRoleGroup: (name: string) => `\`${name}\` is empty. Enter the name of a group from your sign-in provider. ${CORRECT_IT}`,
};
