import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
const helper = readFileSync('tools/agent-html-src/73-multi-accounts.js','utf8');
const oauth = readFileSync('tools/agent-html-src/74-oauth-providers.js','utf8');
const cookie = readFileSync('tools/agent-html-src/76-web-cookie-providers.js','utf8');
const vault = readFileSync('tools/agent-html-src/20-vault.js','utf8');
describe('multiple accounts ui',()=>{
  it('account list with rename disable delete active strategy',()=>{
    for(const t of ['Add account','Rename','Disable','Delete','Make active','least-used','fill-first','device']) expect(helper).toContain(t);
    expect(helper).toContain('cannot guarantee no detection or ban');
  });
  it('inline chips/rename/delete, no native select/prompt/confirm, invalidates caches',()=>{
    expect(helper).not.toContain("h('select'");
    expect(helper).not.toContain('prompt(');
    expect(helper).not.toContain('confirm(');
    expect(helper).toContain('choice-chip');
    expect(helper).toContain('Confirm delete');
    expect(helper).toContain('providers-changed');
    expect(helper).toContain('__routing?.invalidate');
    expect(helper).toContain('nextLabel');
  });
  it('oauth add-account tags the new sign-in',()=>{
    expect(oauth).toContain('__add_account:!!opts.add');
    expect(oauth).toContain("openSettings('providers',p.id)");
  });
  it('web cookie and api key can save as new account',()=>{
    expect(cookie).toContain('Save as new account');
    expect(vault).toContain('Save as new account');
  });
});
