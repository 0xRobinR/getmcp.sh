/** How an agent should start the getmcp MCP server. */
export interface ServerSpec {
  command: string;
  args: string[];
}

export interface Registration {
  registered: boolean;
  command?: string;
  args?: string[];
  /** Where the registration lives, for messages. */
  location: string;
}

export interface SetupOutcome {
  agent: string;
  ok: boolean;
  message: string;
  changed: boolean;
  backup?: string;
}

export interface AgentAdapter {
  id: string;
  name: string;
  /** True if the agent looks installed on this machine. */
  detect(env: NodeJS.ProcessEnv): boolean;
  status(env: NodeJS.ProcessEnv): Registration;
  install(spec: ServerSpec, env: NodeJS.ProcessEnv, opts: { dryRun: boolean }): SetupOutcome;
  uninstall(env: NodeJS.ProcessEnv, opts: { dryRun: boolean }): SetupOutcome;
}

export const SERVER_NAME = 'getmcp';
