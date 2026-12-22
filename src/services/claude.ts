import { config } from "../config/env";
import { logger } from "../config/logger";

export class ClaudeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeUnavailableError";
  }
}

type Complexity = "simple" | "moderate" | "complex";
type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export function getModelForComplexity(complexity: Complexity): string {
  switch (complexity) {
    case "simple":
      return config.claudeSimpleModel;
    case "moderate":
      return config.claudeModerateModel;
    case "complex":
      return config.claudeComplexModel;
  }
}

async function postClaude(
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  if (!config.anthropicApiKey) {
    throw new ClaudeUnavailableError("ANTHROPIC_API_KEY is not configured");
  }

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": config.anthropicApiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new ClaudeUnavailableError(`Claude request failed: ${res.status} ${detail}`);
  }
  return res;
}

function anthropicMessages(
  messages: ChatMessage[],
  imageBase64?: string,
  imageMimeType?: string,
): { system: string; messages: Array<{ role: "user" | "assistant"; content: unknown }> } {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");

  const conversation = messages.filter((message) => message.role !== "system");
  const result = conversation.map((message, index) => {
    if (
      index === conversation.length - 1 &&
      message.role === "user" &&
      imageBase64 &&
      imageMimeType
    ) {
      return {
        role: "user" as const,
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: imageMimeType,
              data: imageBase64,
            },
          },
          { type: "text", text: message.content },
        ],
      };
    }
    return {
      role: message.role as "user" | "assistant",
      content: message.content,
    };
  });

  return { system, messages: result };
}

export async function generateConversationTitle(
  messages: ChatMessage[],
): Promise<string | null> {
  const transcript = messages
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.content}`)
    .join("\n")
    .slice(0, 2000);

  try {
    const timeoutSignal = AbortSignal.timeout(config.claudeQuickTimeoutMs);
    const res = await postClaude(
      {
        model: config.claudeSimpleModel,
        max_tokens: 100,
        messages: [{
          role: "user",
          content:
            `Summarize the following conversation as a short title ` +
            `(max 6 words, no ending punctuation, no quotes). ` +
            `Respond with ONLY the title, nothing else.\n\nConversation:\n${transcript}\n\nTitle:`,
        }],
      },
      timeoutSignal,
    );
    const data = await res.json() as {
      content?: Array<{ type: string; text?: string }>;
    };
    const title = (data.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("")
      .trim()
      .replace(/^["']|["']$/g, "")
      .slice(0, 80);
    return title || null;
  } catch (err) {
    logger.error({ err: (err as Error).message }, "Claude generateConversationTitle failed");
    return null;
  }
}

// The model sometimes garbles the contact address ("fan.gov.ng"). Repair it in the final text.
export function fixContactDetails(text: string): string {
  return text.replace(/\bcustomer[\s-]?service@(?!faan\.gov\.ng\b)[\w-]*\.gov\.ng\b/gi, 'customerservice@faan.gov.ng');
}

export async function chatStream(
  messages: ChatMessage[],
  model: string,
  onDelta: (delta: string) => void,
  options?: { imageBase64?: string; imageMimeType?: string; signal?: AbortSignal },
): Promise<{ content: string; tokensUsed: number; cancelled: boolean }> {
  const timeoutSignal = AbortSignal.timeout(config.claudeChatTimeoutMs);
  const cancelSignal = options?.signal;
  const signal = cancelSignal
    ? AbortSignal.any([timeoutSignal, cancelSignal])
    : timeoutSignal;
  const payloadMessages = anthropicMessages(
    messages,
    options?.imageBase64,
    options?.imageMimeType,
  );

  let res: Response;
  try {
    res = await postClaude(
      {
        model,
        max_tokens: 4096,
        stream: true,
        system: payloadMessages.system || undefined,
        messages: payloadMessages.messages,
      },
      signal,
    );
  } catch (err) {
    if (cancelSignal?.aborted) {
      return { content: "", tokensUsed: 0, cancelled: true };
    }
    throw err;
  }

  if (!res.body) {
    throw new ClaudeUnavailableError("Claude chat stream had no response body");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullContent = "";
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        if (!line.startsWith("data: ")) continue;

        const dataText = line.slice("data: ".length);
        if (!dataText || dataText === "[DONE]") continue;

        const event = JSON.parse(dataText) as {
          type?: string;
          delta?: { text?: string };
          message?: { usage?: { input_tokens?: number } };
          usage?: { output_tokens?: number };
        };
        if (event.type === "message_start") {
          inputTokens = event.message?.usage?.input_tokens ?? 0;
        } else if (event.type === "content_block_delta" && event.delta?.text) {
          fullContent += event.delta.text;
          onDelta(event.delta.text);
        } else if (event.type === "message_delta") {
          outputTokens = event.usage?.output_tokens ?? outputTokens;
        }
      }
    }
  } catch (err) {
    if (cancelSignal?.aborted) {
      return { content: fixContactDetails(fullContent), tokensUsed: inputTokens + outputTokens, cancelled: true };
    }
    throw err;
  }

  return {
    content: fixContactDetails(fullContent),
    tokensUsed: inputTokens + outputTokens,
    cancelled: false,
  };
}
