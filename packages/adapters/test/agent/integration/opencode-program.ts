// The real OpenCode library of the tests: AGENT_TEST_OPENCODE_DIR names where it is installed and AGENT_TEST_NODE the Node that runs it.
const INSTALL_VARIABLE = "AGENT_TEST_OPENCODE_DIR";
const NODE_VARIABLE = "AGENT_TEST_NODE";

export const OPENCODE_DIR = process.env[INSTALL_VARIABLE] ?? null;
export const NODE_PROGRAM = process.env[NODE_VARIABLE] ?? null;
export const HAS_OPENCODE = OPENCODE_DIR !== null && NODE_PROGRAM !== null;
