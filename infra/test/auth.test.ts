import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bearerToken, isMember, MEMBERS_GROUP } from '../lambda/mcp/auth';

test('only a groups list that contains Members counts', () => {
  assert.equal(MEMBERS_GROUP, 'Members');
  assert.equal(isMember(['Members']), true);
  assert.equal(isMember(['Other', 'Members']), true);
  for (const no of [undefined, null, [], 'Members', ['members'], ['Admins'], { Members: true }, 1]) assert.equal(isMember(no), false, JSON.stringify(no));
});

test('bearer tokens come from the Authorization header, and nothing else', () => {
  assert.equal(bearerToken('Bearer abc.def-ghi_jkl'), 'abc.def-ghi_jkl');
  assert.equal(bearerToken('bearer abc'), 'abc');
  for (const bad of [undefined, '', 'Basic abc', 'Bearer', 'Bearer a b']) assert.equal(bearerToken(bad), null, String(bad));
});
