import { Agent, Provider } from "../constants.ts";
import type { InitMessage } from "../protocol.ts";
import type { Guards } from "./guards.ts";

/** The whole configuration of the library for one run: one provider, our deny rules and only the plugins we need. */
export function openCodeConfig(init: InitMessage, guards: Guards) {
  const models = { [init.model]: { name: init.model, limit: { context: Provider.ContextTokens, output: Provider.OutputTokens }, capabilities: Provider.Capabilities } };
  const provider = { name: Provider.Id, package: Provider.Package, settings: { baseURL: init.baseUrl, apiKey: init.key }, models };
  return {
    providers: { [Provider.Id]: provider },
    model: `${Provider.Id}/${init.model}`,
    compaction: { background: false },
    agents: { [Agent.Build]: { system: init.instructions }, title: { disabled: true } },
    plugins: guards.plugins(),
    permissions: guards.permissions(init.tools.map((tool) => tool.name)),
  };
}
