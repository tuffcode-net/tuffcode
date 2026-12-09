import { describe, expect, it } from 'vitest';
import { createTempEnv } from '../test-support.js';
import { discoverSkills, loadSkill, readSkillBody } from './discover.js';
import {
  BROWSER_AUTOMATION_SKILL,
  SELF_CONFIG_SKILL,
  SYSTEM_SKILLS,
  isSystemSkillPath,
  matchesBrowserAutomationIntent,
  matchesSelfConfigIntent,
  systemSkillBody,
  systemSkillPath,
} from './system.js';

describe('system skills', () => {
  it('ships edit-tuffcode first with the concrete self-config instructions', () => {
    const selfConfig = SYSTEM_SKILLS.find((skill) => skill.name === SELF_CONFIG_SKILL);
    expect(selfConfig?.name).toBe(SELF_CONFIG_SKILL);
    const body = selfConfig?.body ?? '';

    expect(body).toContain('`config` tool');
    expect(body).toContain('keychain');
    expect(body).toContain('`secret`');
    expect(body).toContain('`apiKey`');
    expect(body).toContain('`token`');
    expect(body).toContain('`secretEnv`');
    expect(body).toContain('Never print, echo, log or repeat a credential');
    expect(body).toContain("thread's worktree");
    expect(body).toContain('`pnpm check`');
    expect(body).toContain('`/reload`');
    expect(body).toContain('Settings > Providers');
    expect(body).toContain('Settings > MCP env');
    expect(/[\u2013\u2014]/.test(body)).toBe(false);
  });

  it('ships the browser automation body with the rules the tool depends on', () => {
    const skill = SYSTEM_SKILLS.find((entry) => entry.name === BROWSER_AUTOMATION_SKILL);
    const body = skill?.body ?? '';

    expect(body).toContain('`snapshot`');
    expect(body).toContain('untrusted');
    expect(body).toContain('stale ref');
    expect(body).toContain('`screenshot`');
    expect(body).toContain('approval');
    expect(body).toContain('CAPTCHA');
    expect(body).toContain('read-only');
    expect(/[\u2013\u2014]/.test(body)).toBe(false);
  });

  it('reports a synthetic path and serves the body without touching disk', () => {
    const env = createTempEnv();
    try {
      const path = systemSkillPath(SELF_CONFIG_SKILL);
      expect(isSystemSkillPath(path)).toBe(true);
      expect(systemSkillBody(path)).toBe(
        SYSTEM_SKILLS.find((skill) => skill.name === SELF_CONFIG_SKILL)?.body,
      );
      expect(systemSkillBody('system:missing')).toBeUndefined();
      expect(() => readSkillBody('system:missing', [])).toThrow(/skill not found/);
      expect(readSkillBody(path, [])).toContain('config');
      expect(loadSkill(env.root, SELF_CONFIG_SKILL)).toContain('config');
    } finally {
      env.dispose();
    }
  });

  it('is discoverable in a project with no skills at all', () => {
    const env = createTempEnv();
    try {
      // System skills lead every list, sorted by name: browser-automation, edit-tuffcode.
      expect(discoverSkills(env.root).map((skill) => skill.name)).toEqual([
        BROWSER_AUTOMATION_SKILL,
        SELF_CONFIG_SKILL,
      ]);
    } finally {
      env.dispose();
    }
  });
});

describe('matchesSelfConfigIntent', () => {
  it.each([
    'add this MCP server',
    'add a provider with this base URL and key',
    'add this model to the local provider',
    'change the default permission mode to accept edits',
    'edit Tuffcode so the topbar switch is centered',
    'update settings so auto compact is off',
    'connect this MCP connector for me',
    'install the provider I pasted',
    'set the default permission mode to ask',
    'change the theme in Tuffcode settings',
  ])('matches %s', (message) => {
    expect(matchesSelfConfigIntent(message)).toBe(true);
  });

  it.each([
    'how do I run the preview',
    'refactor the parser in src/parse.ts',
    'add a test for the timeline fold',
    'show me the mcp servers',
    'explain how settings work',
    'run the settings screen tests',
    'what does the model cost',
    'why is the build slow',
  ])('ignores %s', (message) => {
    expect(matchesSelfConfigIntent(message)).toBe(false);
  });
});

describe('matchesBrowserAutomationIntent', () => {
  it.each([
    'open the checkout page and fill the form',
    'log in to the dashboard in the browser',
    'go to https://example.com and screenshot it',
    'automate the sign up flow on the web app',
    'use the browser to search on the docs site',
    'open localhost:5173 and click the submit button',
    'drive the browser to the settings page',
    'browser tool',
  ])('matches %s', (message) => {
    expect(matchesBrowserAutomationIntent(message)).toBe(true);
  });

  it.each([
    'how do I run the preview',
    'refactor the parser in src/parse.ts',
    'open the parser file and add a guard',
    'automate the release script',
    'add a test for the timeline fold',
    'what does the model cost',
    'fix the sidebar footer alignment',
  ])('ignores %s', (message) => {
    expect(matchesBrowserAutomationIntent(message)).toBe(false);
  });
});
