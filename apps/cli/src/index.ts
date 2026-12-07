import { buildCli as buildStudioCli } from '@conservationtv/studio-cli';
import { Cli } from 'incur';
import packageJson from '../package.json' with { type: 'json' };
import { apiUrlOf, studioClient } from './api.js';
import { agentCommand } from './commands/agent.js';
import { loginCommand, logoutCommand } from './commands/auth.js';
import { profilesCommand } from './commands/profiles.js';
import { activeProfile, readCredentials } from './credentials.js';
import { mapErrors } from './errors.js';
import { GlobalsSchema, scoped } from './scope.js';

const cli = Cli.create('ctv', {
  description: 'The conservation.tv CLI: the studio API, and agents over iroh',
  version: packageJson.version,
  format: 'json',
  globals: GlobalsSchema
})
  .use(mapErrors)
  .use(scoped)
  .command(loginCommand)
  .command(logoutCommand)
  .command(profilesCommand)
  .command(agentCommand);

buildStudioCli(cli, () => {
  const credentials = readCredentials();
  const active = activeProfile(credentials);
  const apiUrl = active?.apiUrl ?? apiUrlOf('prod');
  const token = active?.session.token;
  return studioClient(apiUrl, token);
});

await cli.serve();
