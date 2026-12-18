import { ConfigError, ServerConfig } from "./config.ts";
import { adapters as allAdapters, EnvVar, Pipeline, policyLayer, WORKTREE_TIMEOUT_MS, worktreeLayer, type HarnessAdapter, type Middleware } from "@stateforge-labs/harness-hooks";
import { loadMiddleware } from "./middleware-loader.ts";
import { AdmissionMode, createHookHandler, loadInstallBundle, serveBun, type AdmissionConfig, type HookHandler, type InstallOptions, type RunningEndpoint } from "@stateforge-labs/harness-hooks/endpoint";
import { logEvent, logInstall } from "./log.ts";
import { installGracefulShutdown } from "./shutdown.ts";
import { bindUserOnly, clearStaleSocket } from "./socket.ts";
import { USAGE_CLOSE_DEADLINE_MS, USAGE_JOIN_MAX_ENTRIES, USAGE_JOIN_TTL_MS } from "./constants.ts";
import { DecisionLog } from "./decision.ts";
import { createPolicyMiddleware, HttpRulesProvider } from "./policy/index.ts";
import { AuthentikTokenSource } from "./auth/index.ts";
import { createUsage } from "./usage/index.ts";

const admissionOf = (config: ServerConfig): AdmissionConfig => {
  if (config.admission === AdmissionMode.TrustedProxy) return { mode: AdmissionMode.TrustedProxy, headers: config.identityHeaders };
  if (config.admission === AdmissionMode.Token) return { mode: AdmissionMode.Token, token: config.token };
  return { mode: AdmissionMode.Loopback };
};

const reportError = (message: string): void => console.error(`harness-hooks: ${message}`);

async function installOf(config: ServerConfig): Promise<InstallOptions | undefined> {
  if (config.installDir === undefined) return undefined;
  const loaded = await loadInstallBundle(config.installDir);
  if (!loaded.ok) {
    reportError(`${EnvVar.HookInstallDir} ${config.installDir} is not served: ${loaded.reason}; /install answers 404`);
    return undefined;
  }
  return {
    bundle: loaded.bundle,
    onServed: (served) => {
      void logInstall(config.logFile, served, new Date().toISOString(), config.logMaxBytes);
    },
  };
}

export class HookServerBuilder {
  #config: ServerConfig | undefined;
  #adapters: ReadonlyMap<string, HarnessAdapter> | undefined;
  readonly #middleware: Middleware[] = [];
  readonly #closers: Array<() => Promise<void>> = [];

  withConfig(config: ServerConfig): this {
    this.#config = config;
    return this;
  }

  withAdapters(adapters: ReadonlyMap<string, HarnessAdapter>): this {
    this.#adapters = adapters;
    return this;
  }

  use(...layers: Middleware[]): this {
    this.#middleware.push(...layers);
    return this;
  }

  async build(): Promise<RunningEndpoint> {
    if (!this.#config || !this.#adapters) throw new Error("HookServerBuilder needs withConfig() and withAdapters() before build()");
    const config = this.#config;
    const layers: Middleware[] = [];
    if (config.policy !== undefined) {
      const decisions = new DecisionLog();
      const tokens = new AuthentikTokenSource({ ...config.policy.auth, timeoutMs: config.policy.timeoutMs });
      const usage = createUsage({
        sink: { url: config.policy.url, caller: config.policy.caller, tokens, ...config.usage, onError: reportError },
        joiner: { ttlMs: USAGE_JOIN_TTL_MS, maxEntries: USAGE_JOIN_MAX_ENTRIES },
        decisions,
      });
      this.#closers.push(() => usage.sink.close(USAGE_CLOSE_DEADLINE_MS));
      const provider = new HttpRulesProvider({ ...config.policy, tokens, onError: reportError });
      layers.push(usage.middleware, createPolicyMiddleware({ provider, decisions, onError: reportError }));
    }
    const pipeline = new Pipeline({ timeoutMs: config.middlewareTimeoutMs, onFault: (message) => console.error(message) })
      .use(...layers)
      .use(...this.#middleware)
      .use(worktreeLayer, { timeoutMs: WORKTREE_TIMEOUT_MS })
      .use(policyLayer);
    const handler = createHookHandler({
      adapters: this.#adapters,
      pipeline,
      admission: admissionOf(config),
      claims: config.admission === AdmissionMode.TrustedProxy ? config.claims : [],
      budgetMs: config.budgetMs,
      maxBodyBytes: config.maxBodyBytes,
      install: await installOf(config),
      onError: (message, error) => console.error(message, error),
      onHandled: ({ payload, handled, client }) => {
        void logEvent(config.logFile, payload, handled, config.logFullPayload, new Date().toISOString(), config.logMaxBytes, client);
      },
    });
    const endpoint = await this.#listen(config, handler);
    const closers = this.#closers;
    return {
      address: endpoint.address,
      close: async (options) => {
        await endpoint.close(options);
        await Promise.all(closers.map((close) => close()));
      },
    };
  }

  async #listen(config: ServerConfig, handler: HookHandler): Promise<RunningEndpoint> {
    if (config.socketPath === undefined) return serveBun({ handler, listen: { port: config.port, host: config.host }, maxBodyBytes: config.maxBodyBytes });
    const socketPath = config.socketPath;
    await clearStaleSocket(socketPath);
    return bindUserOnly(socketPath, () => serveBun({ handler, listen: { socketPath }, maxBodyBytes: config.maxBodyBytes }));
  }
}

if (import.meta.main) {
  let config: ServerConfig;
  let middleware: Middleware[];
  try {
    config = new ServerConfig();
    middleware = await loadMiddleware(config.middleware);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`harness-hooks: ${err.message}`);
    process.exit(2);
  }
  if (config.admission === AdmissionMode.Loopback) console.warn(`${EnvVar.HookToken} is empty: auth disabled (loopback only)`);
  const server = await new HookServerBuilder().withConfig(config).withAdapters(allAdapters).use(...middleware).build();
  if ("port" in server.address) console.log(`harness-hooks listening on ${server.address.host}:${server.address.port}`);
  else console.log(`harness-hooks listening on unix:${server.address.socketPath}`);
  installGracefulShutdown(server, config.shutdownGraceMs);
}
