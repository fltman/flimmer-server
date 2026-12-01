import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultWorkspaceName } from '../src/lib/workspace-name.js';

test('a new account\'s workspace is named in English unless the client asks for Swedish', () => {
  assert.equal(defaultWorkspaceName('Nora Nyberg', undefined), "Nora Nyberg's Workspace");
  assert.equal(defaultWorkspaceName('Nora Nyberg', 'en'), "Nora Nyberg's Workspace");
  assert.equal(defaultWorkspaceName('Nora Nyberg', 'de'), "Nora Nyberg's Workspace");
});

test('with ?lang=sv the workspace gets a Swedish name with a correct genitive', () => {
  assert.equal(defaultWorkspaceName('Nora Nyberg', 'sv'), 'Nora Nybergs arbetsyta');
  assert.equal(defaultWorkspaceName('Nora Nyberg', 'sv-SE'), 'Nora Nybergs arbetsyta');
  assert.equal(defaultWorkspaceName('Lars', 'sv'), 'Lars arbetsyta');
  assert.equal(defaultWorkspaceName('Max', 'sv'), 'Max arbetsyta');
  assert.equal(defaultWorkspaceName('Inez Diaz', 'sv'), 'Inez Diaz arbetsyta');
  assert.equal(defaultWorkspaceName('  Åsa  ', 'sv'), 'Åsas arbetsyta');
});
