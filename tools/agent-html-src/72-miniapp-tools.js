/* Mini-app agent tools reach the agent.

   The App Browser host (bridge/app-browser.ts, appBrowser.agentTools) reads every installed
   mini app's nativekit.agent.json and SKILL.md, and registerWithAgent() publishes three UI
   tools to the native agent through NativeKit.agent.registerUiTool:
     - ui__miniapp_tools   list the tools installed mini apps offer
     - ui__miniapp_skill   read one app's SKILL.md
     - ui__miniapp_call    run one tool (the host asks the user; writes carry an undo id)
   Nothing called registerWithAgent(), so the agent never saw them. UI tools live in the
   page that registered them, and this page is the agent's chat, so they are registered
   here right after boot, beside the page's own UI tools (registerUiTools), and only when
   the engine has the uiTools feature. Failures go to the event log; the chat keeps
   working without the tools. */
const MiniAppAgentTools = (() => {
  let state = 'idle'; // idle | registering | registered | unavailable | failed
  let lastError = '';
  let inflight = null;

  function host() {
    const kit = nativeKit();
    const tools = kit && kit.appBrowser && kit.appBrowser.agentTools;
    return tools && typeof tools.registerWithAgent === 'function' ? tools : null;
  }

  async function register() {
    if (state === 'registered') return state;
    if (inflight) return inflight;
    if (!engine.has('uiTools') || !host()) { state = 'unavailable'; return state; }
    inflight = (async () => {
      state = 'registering';
      try {
        await host().registerWithAgent();
        state = 'registered';
        lastError = '';
        eventLog.add('engine', 'mini-app tools registered: ui__miniapp_tools, ui__miniapp_skill, ui__miniapp_call');
      } catch (e) {
        state = 'failed';
        lastError = String((e && e.message) || e);
        eventLog.add('error', `registerWithAgent (mini-app tools): ${lastError}`);
      } finally {
        inflight = null;
      }
      return state;
    })();
    return inflight;
  }

  const previousBoot = ChatRuntime.prototype.boot;
  ChatRuntime.prototype.boot = async function bootMiniAppTools(...args) {
    const out = await previousBoot.apply(this, args);
    if (bridge.available && this.ready) await register();
    return out;
  };

  return { register, status: () => ({ state, error: lastError }) };
})();
if (typeof window !== 'undefined') window.MiniAppAgentTools = MiniAppAgentTools;
