#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The Linux sandbox can hide the socket type from Node's stdout stream. Write to the fd as gog does.
const output = (value) => writeFileSync(1, value + '\n');
const args = process.argv.slice(2);
if (!process.env.GOG_DATA_DIR) {
  output('fixture-host');
} else {
  const data = process.env.GOG_DATA_DIR;
  const authorization = join(data, 'keyring', 'grant');
  if (args.includes('--version')) output('v0.43.0');
  else if (args.includes('credentials')) {
    mkdirSync(join(data, 'keyring'), { mode: 0o700 });
    writeFileSync(join(data, 'credentials.json'), readFileSync(0), { mode: 0o600 });
  } else if (args.includes('import'))
    writeFileSync(authorization, readFileSync(0), { mode: 0o600 });
  else {
    const { email } = JSON.parse(readFileSync(authorization, 'utf8'));
    if (args.includes('oauth2.userinfo.get'))
      output(JSON.stringify({ email, verified_email: true }));
    else if (args.includes('drive') && args.includes('ls')) output(email);
    else process.exit(1);
  }
}
