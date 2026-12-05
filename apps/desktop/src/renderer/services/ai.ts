import { AIHttpError, AIResponseError } from "./ai-failure";
import {
  createStreamState,
  processStreamTextChunk,
  finalizeStreamState,
  handleStreamResponse,
  isUnsupportedStream,
} from "./ai-chat-stream";
import {
  buildChatEndpointFromBase,
  buildHeadersForProtocol,
  resolveAIProtocol,
  resolveProtocolBase,
} from "@prompthub/shared/utils/ai-protocol";
import { AI_REQUEST_TIMEOUT_MS } from "@prompthub/shared/constants/ai";
import type {
  AIConfig,
  AITestResult,
  ChatCompletionRequest,
  ChatCompletionOptions,
  ChatCompletionResponse,
  ChatCompletionResult,
  ChatMessage,
  ChatMessageContent,
  ImageTestResult,
  MultiModelCompareResult,
  PromptRewriteInput,
  PromptRewriteResult,
  StreamCallbacks,
} from "./ai-types";
import {
  generateSkillContentWithCompletion,
  multiModelCompareWithCompletion,
  polishSkillContentWithCompletion,
  rewritePromptDraftWithCompletion,
} from "./ai-content-workflows";
import {
  createResponseLike,
  createFetchResponseLike,
  getAITransport,
  getErrorMessageFromResponse,
  requestAIEndpoint,
  type ResponseLike,
} from "./ai-request";
import { generateImage } from "./ai-image";

import {
  normalizeAssistantContent,
  toAnthropicMessageContent,
} from "./ai-anthropic";

export { generateImage };
export type * from "./ai-types";
export { buildMessagesFromPrompt } from "./ai-content-workflows";
export {
  fetchAvailableModels,
  getApiEndpointPreview,
  getImageApiEndpointPreview,
} from "./ai-model-discovery";

export {
  getBaseUrl,
  normalizeApiUrlInput,
} from "@prompthub/shared/utils/ai-protocol";

/**
 * AI Service - Call various AI model APIs
 * Most domestic and international service providers are compatible with OpenAI format
 * AI 服务 - 调用各种 AI 模型 API
 * 大部分国内外服务商都兼容 OpenAI 格式
 */

const AI_CONNECTION_TEST_MAX_TOKENS = 8;
const AI_CONNECTION_TEST_PROMPT = "Reply with exactly: OK";

function isGeminiApiHost(apiUrl: string): boolean {
  return apiUrl.includes("generativelanguage.googleapis.com");
}

function isGeminiOpenAICompatEndpoint(endpoint: string): boolean {
  return (
    endpoint.includes("generativelanguage.googleapis.com") &&
    endpoint.includes("/openai/")
  );
}

/**
 * 调用 AI 模型进行对话（支持流式输出和思考模型）
 * Call AI model for chat (supports streaming and thinking models)
 */
export async function chatCompletion(
  config: AIConfig,
  messages: ChatMessage[],
  options?: ChatCompletionOptions,
): Promise<ChatCompletionResult> {
  const { provider, apiKey, apiUrl, model, chatParams } = config;
  const providerId = provider?.toLowerCase() || "";
  const protocol = resolveAIProtocol(config);
  const isGemini = protocol === "gemini";
  const isAnthropic = protocol === "anthropic";
  const normalizedModel = isGemini ? model.replace(/^models\//, "") : model;
  const requestTimeoutMs = options?.timeoutMs ?? AI_REQUEST_TIMEOUT_MS;

  if (!apiKey) {
    throw new Error("API Key is not configured");
  }

  if (!apiUrl) {
    throw new Error("API URL is not configured");
  }

  if (!model) {
    throw new Error("No model selected");
  }

  const endpoint = buildChatEndpointFromBase(
    resolveProtocolBase(apiUrl, protocol),
  );

  // 合并参数：config.chatParams < options（options 优先级更高）
  // Merge parameters: config.chatParams < options (options takes precedence)
  const mergedParams = {
    temperature: options?.temperature ?? chatParams?.temperature ?? 0.7,
    maxTokens: options?.maxTokens ?? chatParams?.maxTokens ?? 2048,
    topP: options?.topP ?? chatParams?.topP,
    topK: options?.topK ?? chatParams?.topK,
    frequencyPenalty: options?.frequencyPenalty ?? chatParams?.frequencyPenalty,
    presencePenalty: options?.presencePenalty ?? chatParams?.presencePenalty,
    stream: options?.stream ?? chatParams?.stream ?? false,
    enableThinking:
      options?.enableThinking ?? chatParams?.enableThinking ?? false,
  };

  if (isAnthropic) {
    mergedParams.stream = false;
  }

  // 构建请求头 / Build request headers
  const headers = buildHeadersForProtocol(protocol, apiKey, {
    accept: mergedParams.stream ? "text/event-stream" : "application/json",
  });

  // 检测是否为需要 max_completion_tokens 的新模型
  // Detect if it's a new model that requires max_completion_tokens
  // Updated for Issue #21: Support automatic fallback/retry for token parameters
  const modelLower = model.toLowerCase();
  let useMaxCompletionTokens =
    modelLower.includes("o1") ||
    modelLower.includes("o3") ||
    modelLower.includes("gpt-4o") ||
    modelLower.includes("gpt-4.5") ||
    /gpt-[5-9]/.test(modelLower) || // Matches gpt-5, gpt-5.2, gpt-6, etc.
    providerId.includes("openai");

  // 构建请求体 / Build request body
  const body: ChatCompletionRequest = {
    model: normalizedModel,
    messages,
    temperature: mergedParams.temperature,
    stream: mergedParams.stream,
  };

  if (isAnthropic) {
    const anthropicMessages = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: toAnthropicMessageContent(message.content),
      }));

    const anthropicBody: Record<string, unknown> = {
      model,
      max_tokens: mergedParams.maxTokens,
      messages: anthropicMessages,
      stream: false,
    };

    const systemMessage = messages.find((message) => message.role === "system");
    if (systemMessage) {
      anthropicBody.system = normalizeAssistantContent(systemMessage.content);
    }

    const requestBody = JSON.stringify(anthropicBody);
    const response = await requestAIEndpoint({
      method: "POST",
      url: endpoint,
      headers,
      body: requestBody,
      timeoutMs: requestTimeoutMs,
    });

    if (!response.ok) {
      throw new AIHttpError(response.status, await getErrorMessageFromResponse(response));
    }

    const data = await response.json<{
      content?: Array<{ type?: string; text?: string }>;
    }>();
    const content = (data.content || [])
      .filter((item) => item?.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("");

    if (!content) {
      throw new AIResponseError("Unexpected response");
    }

    return {
      content,
    };
  }

  // 根据模型类型选择正确的 token 限制参数
  // Choose the correct token limit parameter based on model type
  if (useMaxCompletionTokens) {
    body.max_completion_tokens = mergedParams.maxTokens;
  } else {
    body.max_tokens = mergedParams.maxTokens;
  }

  // 添加可选参数 / Add optional parameters
  if (mergedParams.topP !== undefined) {
    body.top_p = mergedParams.topP;
  }
  if (mergedParams.topK !== undefined) {
    body.top_k = mergedParams.topK;
  }
  if (!isGemini && mergedParams.frequencyPenalty !== undefined) {
    body.frequency_penalty = mergedParams.frequencyPenalty;
  }
  if (!isGemini && mergedParams.presencePenalty !== undefined) {
    body.presence_penalty = mergedParams.presencePenalty;
  }

  // 检测是否为 Qwen 模型 / Detect if Qwen model
  const isQwen =
    providerId.includes("qwen") ||
    providerId.includes("dashscope") ||
    model.toLowerCase().includes("qwen");

  // 处理思考模式 / Handle thinking mode
  // 只有在流式模式下才能启用思考，非流式必须禁用
  if (isQwen) {
    if (mergedParams.stream && mergedParams.enableThinking) {
      body.enable_thinking = true;
    } else {
      body.enable_thinking = false;
    }
  } else if (mergedParams.enableThinking) {
    // 其他支持思考的模型（如 DeepSeek）
    body.enable_thinking = true;
  }

  // 处理自定义参数 / Handle custom parameters
  const customParams = chatParams?.customParams;
  if (customParams && typeof customParams === "object") {
    const bodyAny = body as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(customParams)) {
      if (key && value !== undefined && value !== "") {
        bodyAny[key] = value;
      }
    }
  }

  // 处理输出格式 / Handle response format (Issue #38)
  if (options?.responseFormat && options.responseFormat.type !== "text") {
    if (options.responseFormat.type === "json_object") {
      body.response_format = { type: "json_object" };
    } else if (
      options.responseFormat.type === "json_schema" &&
      options.responseFormat.jsonSchema
    ) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: options.responseFormat.jsonSchema.name,
          strict: options.responseFormat.jsonSchema.strict ?? true,
          schema: options.responseFormat.jsonSchema.schema,
        },
      };
    }
  }

  const transport = getAITransport();
  // Keep the wire request and transport mode consistent even with custom parameters.
  body.stream = mergedParams.stream;
  let receivedStreamDelta = false;

  const sendRequest = async (): Promise<{
    streamResult?: ChatCompletionResult;
    response?: ResponseLike;
  }> => {
    const requestBody = JSON.stringify(body);

    if (mergedParams.stream && transport) {
      const streamState = createStreamState();
      let streamError: string | null = null;

      const response = await transport.requestStream(
        {
          method: "POST",
          url: endpoint,
          headers,
          body: requestBody,
          timeoutMs: requestTimeoutMs,
        },
        {
          onChunk: (chunk) => {
            void processStreamTextChunk(
              chunk,
              streamState,
              options?.onStream,
              options?.streamCallbacks,
            );
            receivedStreamDelta ||= streamState.chunkCount > 0;
          },
          onError: (error) => {
            streamError = error;
          },
        },
      );

      if (streamError) {
        throw new Error(streamError);
      }
      if (streamState.error) throw new Error(streamState.error);
      if (!response.ok) {
        if (receivedStreamDelta)
          throw new AIHttpError(response.status,
            await getErrorMessageFromResponse(createResponseLike(response)),
          );
        return { response: createResponseLike(response) };
      }
      if (response.body && !receivedStreamDelta) {
        return { response: createResponseLike(response) };
      }

      await processStreamTextChunk(
        "",
        streamState,
        options?.onStream,
        options?.streamCallbacks,
        { flush: true },
      );

      return {
        streamResult: finalizeStreamState(
          streamState,
          options?.streamCallbacks,
        ),
      };
    }

    if (transport) {
      const response = await transport.request({
        method: "POST",
        url: endpoint,
        headers,
        body: requestBody,
        timeoutMs: requestTimeoutMs,
      });
      return { response: createResponseLike(response) };
    }

    if (mergedParams.stream) {
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () =>
          controller.abort(
            new Error(`Request timeout after ${requestTimeoutMs}ms`),
          ),
        requestTimeoutMs,
      );
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: requestBody,
          signal: controller.signal,
        });
        if (
          !response.ok ||
          response.headers.get("content-type")?.includes("application/json")
        ) {
          return {
            response: createFetchResponseLike(response, await response.text()),
          };
        }
        return {
          streamResult: await handleStreamResponse(
            response,
            options?.onStream,
            options?.streamCallbacks,
          ),
        };
      } finally {
        clearTimeout(timeoutId);
      }
    }

    return {
      response: await requestAIEndpoint({
        method: "POST",
        url: endpoint,
        headers,
        body: requestBody,
        timeoutMs: requestTimeoutMs,
      }),
    };
  };

  try {
    let requestResult = await sendRequest();
    let response = requestResult.response;

    const retried = { stream: false, tokens: false, thinking: false };
    while (response && !response.ok) {
      const errorMessage = await getErrorMessageFromResponse(response);
      const parameterError = [400, 422].includes(response.status);
      const tokenError =
        parameterError &&
        (errorMessage.includes("'max_tokens' is not supported") ||
          errorMessage.includes("'max_completion_tokens' is not supported") ||
          errorMessage.includes("Use 'max_completion_tokens' instead") ||
          errorMessage.includes("Use 'max_tokens' instead"));
      const thinkingError =
        parameterError &&
        (errorMessage.includes("enable_thinking must be set to false") ||
          errorMessage.includes("enable_thinking only support stream") ||
          errorMessage.includes("parameter.enable_thinking"));
      if (
        mergedParams.stream &&
        !receivedStreamDelta &&
        !retried.stream &&
        isUnsupportedStream(response.status, errorMessage)
      ) {
        retried.stream = true;
        mergedParams.stream = false;
        body.stream = false;
        if (isQwen) body.enable_thinking = false;
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === "accept")
            headers[name] = "application/json";
        }
      } else if (tokenError && !retried.tokens) {
        retried.tokens = true;
        if (useMaxCompletionTokens) {
          delete body.max_completion_tokens;
          body.max_tokens = mergedParams.maxTokens;
        } else {
          delete body.max_tokens;
          body.max_completion_tokens = mergedParams.maxTokens;
        }
      } else if (thinkingError && !retried.thinking) {
        retried.thinking = true;
        body.enable_thinking = false;
      } else {
        throw new AIHttpError(response.status, errorMessage);
      }
      requestResult = await sendRequest();
      response = requestResult.response;
    }

    if (requestResult.streamResult) {
      return requestResult.streamResult;
    }

    if (!response) {
      throw new AIResponseError("Empty response");
    }

    // 非流式响应 / Non-streaming response
    const data: ChatCompletionResponse = await response.json();

    if (!data.choices || data.choices.length === 0) {
      throw new AIResponseError("Empty response");
      // AI returned empty result
    }

    const message = data.choices[0].message;
    return {
      content: normalizeAssistantContent(message.content),
      thinkingContent: message.reasoning_content,
    };
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("网络请求失败，请检查网络连接");
    // Network request failed, please check network connection
  }
}

/**
 * 测试 AI 配置是否可用（带详细结果，支持流式输出）
 * Test AI configuration (with detailed results, supports streaming)
 */
export async function testAIConnection(
  config: AIConfig,
  testPrompt?: string,
  streamCallbacks?: StreamCallbacks,
): Promise<AITestResult> {
  const startTime = Date.now();
  const prompt = testPrompt || AI_CONNECTION_TEST_PROMPT;

  // 连接测试只验证端点和模型能否响应，不能继承长文本生成参数。
  // A connection test is a lightweight probe, not a full generation benchmark.

  try {
    const result = await chatCompletion(
      config,
      [{ role: "user", content: prompt }],
      {
        temperature: 0,
        maxTokens: AI_CONNECTION_TEST_MAX_TOKENS,
        stream: false,
        enableThinking: false,
        streamCallbacks,
        timeoutMs: AI_REQUEST_TIMEOUT_MS,
      },
    );

    return {
      id: config.id,
      success: true,
      response: result.content,
      thinkingContent: result.thinkingContent,
      latency: Date.now() - startTime,
      model: config.model,
      provider: config.provider,
    };
  } catch (error) {
    return {
      id: config.id,
      success: false,
      error: error instanceof Error ? error.message : "未知错误",
      latency: Date.now() - startTime,
      model: config.model,
      provider: config.provider,
    };
  }
}

/**
 * 并行测试多个 AI 配置（用于对比）
 * Test multiple AI configurations in parallel (for comparison)
 */
export async function compareAIModels(
  configs: AIConfig[],
  testPrompt: string,
): Promise<AITestResult[]> {
  const promises = configs.map((config) =>
    testAIConnection(config, testPrompt),
  );
  return Promise.all(promises);
}

/**
 * 测试图像生成模型
 * 注意：不同 API 对参数的支持不同，测试时只传递最基本的参数
 * Test image generation model
 * Note: Different APIs support different parameters, only pass basic parameters during testing
 */
export async function testImageGeneration(
  config: AIConfig,
  testPrompt?: string,
): Promise<ImageTestResult> {
  const startTime = Date.now();
  const prompt = testPrompt || "A cute cat sitting on a windowsill";

  try {
    // 测试时不传递 size 等参数，让 API 使用默认值
    // Don't pass size and other parameters during testing, let API use default values
    const result = await generateImage(
      { ...config, imageParams: undefined },
      prompt,
      { n: 1 },
    );

    const imageData = result.data[0];

    return {
      success: true,
      imageUrl: imageData.url,
      imageBase64: imageData.b64_json,
      revisedPrompt: imageData.revised_prompt,
      latency: Date.now() - startTime,
      model: config.model,
      provider: config.provider,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "未知错误",
      latency: Date.now() - startTime,
      model: config.model,
      provider: config.provider,
    };
  }
}

export async function generateSkillContent(
  config: AIConfig,
  skillName: string,
  skillPurpose: string,
  streamCallbacks?: StreamCallbacks,
  customSystemPrompt?: string,
): Promise<string> {
  return generateSkillContentWithCompletion(
    chatCompletion,
    config,
    skillName,
    skillPurpose,
    streamCallbacks,
    customSystemPrompt,
  );
}

export async function polishSkillContent(
  config: AIConfig,
  existingContent: string,
  skillName?: string,
  streamCallbacks?: StreamCallbacks,
): Promise<string> {
  return polishSkillContentWithCompletion(
    chatCompletion,
    config,
    existingContent,
    skillName,
    streamCallbacks,
  );
}

export async function rewritePromptDraft(
  config: AIConfig,
  input: PromptRewriteInput,
): Promise<PromptRewriteResult> {
  return rewritePromptDraftWithCompletion(chatCompletion, config, input);
}

// ============ 多模型对比分析 ============
// ============ Multi-Model Comparison Analysis ============

/**
 * Multi-model prompt comparison (parallel execution, supports streaming)
 * 多模型提示词对比分析（并行执行，支持流式输出）
 */
export async function multiModelCompare(
  configs: AIConfig[],
  messages: ChatMessage[],
  options?: {
    stream?: boolean;
    temperature?: number;
    maxTokens?: number;
    responseFormat?: ChatCompletionOptions["responseFormat"];
    streamCallbacksMap?: Map<string, StreamCallbacks>; // Streaming callback for each model
    // 每个模型的流式回调
  },
): Promise<MultiModelCompareResult> {
  return multiModelCompareWithCompletion(
    chatCompletion,
    configs,
    messages,
    options,
  );
}
