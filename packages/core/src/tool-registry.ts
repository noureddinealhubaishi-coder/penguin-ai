import type { ToolDefinition, ToolRegistry } from './types.js';

function normalizeTool(tool: ToolDefinition): ToolDefinition {
  const name = tool.name.trim();
  if (name.length === 0) {
    throw new Error('Tool name must not be empty');
  }
  const description = tool.description.trim();
  if (description.length === 0) {
    throw new Error('Tool description must not be empty');
  }
  if (typeof tool.inputSchema !== 'object' || tool.inputSchema === null) {
    throw new Error('Tool inputSchema must be an object');
  }
  return Object.freeze({
    name,
    description,
    inputSchema: Object.freeze({ ...tool.inputSchema }),
  });
}

/**
 * Creates an in-memory registry. It can register a tool, list tools in insertion order and look
 * one up by name. It does not execute tools; execution belongs to a later phase.
 */
export function createToolRegistry(): ToolRegistry {
  const tools = new Map<string, ToolDefinition>();

  return {
    register(tool) {
      const normalized = normalizeTool(tool);
      if (tools.has(normalized.name)) {
        throw new Error(`Tool already registered: ${normalized.name}`);
      }
      tools.set(normalized.name, normalized);
    },
    list() {
      return Object.freeze([...tools.values()]);
    },
    get(name) {
      return tools.get(name);
    },
  };
}
