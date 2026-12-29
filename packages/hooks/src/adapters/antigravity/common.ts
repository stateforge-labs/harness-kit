import { z } from "zod";

export const common = {
  artifactDirectoryPath: z.string(),
  conversationId: z.string(),
  cwd: z.string().optional(),
  hookEventName: z.string().optional(),
  lastUserInput: z.string().optional(),
  modelName: z.string(),
  rootConversationId: z.string().optional(),
  transcriptPath: z.string(),
  workspacePaths: z.array(z.string()),
};

export const toolCallSchema = z.object({
  args: z.record(z.string(), z.unknown()),
  id: z.string(),
  name: z.string(),
});
