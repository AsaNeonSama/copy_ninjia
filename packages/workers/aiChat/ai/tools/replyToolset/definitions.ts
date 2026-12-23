import type { AiToolDefinition } from "../../../../../types/aiChat/provider";
import { sendMessageDefinitionCache } from "../../../../../cache/workers/aiChat/replies";
import {
  ABUSE_MARK_TOOL_INSTRUCTION,
  ABUSE_MARK_USER_ID_DESCRIPTION,
  ADD_REACTION_TOOL_INSTRUCTION,
} from "../../../../../consts/aiChat/prompts/tools";
import {
  SEND_MESSAGE_DEFINITION_CACHE_MAX,
  SEND_MESSAGE_PARAMETERS_SCHEMA,
} from "../../../../../consts/aiChat/tools";
import {
  ABUSE_MARK_TOOL,
  ADD_REACTION_TOOL,
  SEND_MESSAGE_TOOL,
} from "../../../../../consts/tools";

/**
 * 获取或缓存 `send_message` 只读工具声明；instruction 为当前台词语言对应的工具说明。
 * @param instruction 当前台词语言对应的 send_message 工具说明文本。
 * @returns 只读的 send_message 工具定义对象。
 */
export function buildSendMessageToolDefinition(instruction: string): Readonly<AiToolDefinition> {
  const cached: Readonly<AiToolDefinition> | undefined = sendMessageDefinitionCache.get(instruction);
  if (cached !== undefined) return cached;
  const definition: Readonly<AiToolDefinition> = {
    name: SEND_MESSAGE_TOOL,
    description: instruction,
    parametersJsonSchema: SEND_MESSAGE_PARAMETERS_SCHEMA,
  };
  if (sendMessageDefinitionCache.size < SEND_MESSAGE_DEFINITION_CACHE_MAX) {
    sendMessageDefinitionCache.set(instruction, definition);
  }
  return definition;
}

/** 静态只读 `add_reaction` 工具声明常量。 */
export const ADD_REACTION_TOOL_DEFINITION: Readonly<AiToolDefinition> = {
  name: ADD_REACTION_TOOL,
  description: ADD_REACTION_TOOL_INSTRUCTION,
  parametersJsonSchema: {
    type: "object",
    properties: {
      emoji: { type: "string", description: "要扣的反应 emoji，必须是清单里列出的其中一个。" },
    },
    required: ["emoji"],
  },
};

/** 静态只读 `abuse_mark` 工具声明常量。 */
export const ABUSE_MARK_TOOL_DEFINITION: Readonly<AiToolDefinition> = {
  name: ABUSE_MARK_TOOL,
  description: ABUSE_MARK_TOOL_INSTRUCTION,
  parametersJsonSchema: {
    type: "object",
    properties: {
      user_id: { type: "integer", description: ABUSE_MARK_USER_ID_DESCRIPTION },
    },
    required: ["user_id"],
  },
};
