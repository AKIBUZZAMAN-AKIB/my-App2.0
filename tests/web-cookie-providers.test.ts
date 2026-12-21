import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const src = readFileSync(path.join(root, 'tools/agent-html-src/76-web-cookie-providers.js'), 'utf8');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');
const rust = readFileSync(path.join(root, 'plugins/native-agent/rust/native-agent-ffi/src/web_cookie_providers.rs'), 'utf8');

const READY = ['deepseek-web','claude-web','kimi-web','huggingchat','perplexity-web','venice-web','notion-web','gemini-web','blackbox-web','t3-web'];
const REMOVED = ['adapta-web','adobe-firefly','chatgpt-web','chatgpt-web-codex','chatplayground','conol-web','copilot-m365-web','copilot-web','doubao-web','grok-web','hyperagent','inner-ai','lmarena','maxai','muse-spark-web','notrack-web','poe-web','promptql','syntx','tencent-aistudio-web','tinycms-web','twinmind','v0-vercel-web','yuanbao-web','zai-web','zenmux-free'];

describe('web cookie providers', () => {
  it('lists only the 10 chat-ready providers with how-to-get instructions', () => {
    for (const id of READY) {
      expect(src).toContain(`"id": "${id}"`);
      expect(rust).toContain(`"${id}"`);
    }
    expect((src.match(/"id":/g) || []).length).toBe(10);
    expect(src).toContain('userToken');
    expect(src).toContain('may violate the provider terms');
    expect(src).toContain("'web_cookie'");
  });

  it('does not list removed credential-only providers anywhere', () => {
    for (const id of REMOVED) {
      expect(src).not.toContain(`"id": "${id}"`);
      expect(rust).not.toContain(`"${id}"`);
    }
    expect(src).not.toContain('Blocked:');
    expect(src).not.toContain('Credential only');
    expect(rust).not.toContain('CredentialOnly');
    expect((src.match(/"ready": true/g) || []).length).toBe(10);
  });

  it('ships in agent.html beside OAuth', () => {
    expect(html).toContain('Web Cookie providers');
    expect(html).toContain('web-cookie-open');
    expect(html).toContain('OAuth providers');
    for (const id of REMOVED) expect(html).not.toContain(`"id": "${id}"`);
  });
});
