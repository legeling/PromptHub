import { AI_REQUEST_TIMEOUT_MS } from "@prompthub/shared/constants/ai";
import { AIHttpError } from "./ai-failure";
import { generateImageOpenAI } from "./ai-image-openai";
import {
  getFormattedErrorMessageFromResponse,
  requestAIEndpoint,
} from "./ai-request";
import type {
  AIConfig,
  ImageGenerationResponse,
  ImageReferenceAttachment,
} from "./ai-types";

/**
 * 调用图像生成模型
 * 支持多种供应商：OpenAI, FLUX, Ideogram, Recraft, Stability AI, Replicate 等
 * Call image generation model
 * Supports multiple providers: OpenAI, FLUX, Ideogram, Recraft, Stability AI, Replicate, etc.
 */
export async function generateImage(
  config: AIConfig,
  prompt: string,
  options?: {
    size?: string; // 不同 API 支持不同的尺寸格式 / Different APIs support different size formats
    quality?: "standard" | "hd";
    style?: "vivid" | "natural";
    n?: number;
    response_format?: "url" | "b64_json";
    aspect_ratio?: string; // FLUX/Ideogram 使用
    referenceImages?: ImageReferenceAttachment[];
  },
): Promise<ImageGenerationResponse> {
  const { apiKey, apiUrl, model, provider } = config;
  const mergedOptions = {
    ...config.imageParams,
    ...options,
  };

  if (!apiKey) {
    throw new Error("API Key is not configured");
  }

  if (!apiUrl) {
    throw new Error("API URL is not configured");
  }

  // Reference transport follows the configured protocol; brand-specific
  // text-to-image adapters below do not serialize reference attachments.
  if (mergedOptions.referenceImages?.length) {
    return config.apiProtocol === "gemini"
      ? generateImageGemini(apiKey, apiUrl, model, prompt, mergedOptions)
      : generateImageOpenAI(apiKey, apiUrl, model, prompt, mergedOptions);
  }

  // 根据供应商选择不同的 API 调用方式
  // Choose different API calling methods based on provider
  const providerLower = (provider || "").toLowerCase();
  const modelLower = (model || "").toLowerCase();

  // FLUX (Black Forest Labs)
  if (providerLower === "flux" || apiUrl.includes("bfl.ai")) {
    return await generateImageFlux(
      apiKey,
      apiUrl,
      model,
      prompt,
      mergedOptions,
    );
  }

  // Ideogram
  if (providerLower === "ideogram" || apiUrl.includes("ideogram.ai")) {
    return await generateImageIdeogram(
      apiKey,
      apiUrl,
      model,
      prompt,
      mergedOptions,
    );
  }

  // Recraft
  if (providerLower === "recraft" || apiUrl.includes("recraft.ai")) {
    return await generateImageRecraft(
      apiKey,
      apiUrl,
      model,
      prompt,
      mergedOptions,
    );
  }

  // Replicate
  if (providerLower === "replicate" || apiUrl.includes("replicate.com")) {
    return await generateImageReplicate(apiKey, model, prompt, mergedOptions);
  }

  // Stability AI
  if (providerLower === "stability" || apiUrl.includes("stability.ai")) {
    return await generateImageStability(
      apiKey,
      apiUrl,
      model,
      prompt,
      mergedOptions,
    );
  }

  // Google/Gemini Image Generation (uses generateContent API, not OpenAI format)
  // Match on provider='google'/'gemini', URL containing googleapis, or model name heuristics
  if (
    providerLower === "google" ||
    providerLower === "gemini" ||
    apiUrl.includes("generativelanguage.googleapis.com") ||
    (modelLower.includes("gemini") &&
      (modelLower.includes("image") || modelLower.includes("imagen")))
  ) {
    return await generateImageGemini(
      apiKey,
      apiUrl,
      model,
      prompt,
      mergedOptions,
    );
  }

  // OpenAI-compatible format (includes OpenAI, Azure, etc.)
  return await generateImageOpenAI(
    apiKey,
    apiUrl,
    model,
    prompt,
    mergedOptions,
  );
}

// Google Gemini Image Generation via generateContent API
// Google Gemini 通过 generateContent API 生成图片
async function generateImageGemini(
  apiKey: string,
  apiUrl: string,
  model: string,
  prompt: string,
  options?: { n?: number; referenceImages?: ImageReferenceAttachment[] },
): Promise<ImageGenerationResponse> {
  // Build endpoint - Gemini uses generateContent
  // 构建端点 - Gemini 使用 generateContent
  let endpoint = apiUrl.replace(/\/$/, "");

  // Handle different URL formats
  if (endpoint.includes("/chat/completions")) {
    endpoint = endpoint.replace("/chat/completions", "");
  }
  if (endpoint.includes("/v1beta")) {
    endpoint = `${endpoint}/models/${model}:generateContent`;
  } else if (endpoint.includes("/v1")) {
    endpoint = endpoint.replace("/v1", "/v1beta");
    endpoint = `${endpoint}/models/${model}:generateContent`;
  } else {
    // Assume it's a proxy, try OpenAI-compatible chat endpoint
    endpoint = `${endpoint}/v1/chat/completions`;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  let body: Record<string, any>;

  // Check if using native Gemini API or OpenAI-compatible proxy
  if (endpoint.includes(":generateContent")) {
    // Native Gemini API format
    headers["x-goog-api-key"] = apiKey;
    body = {
      contents: [
        {
          parts: [
            { text: prompt },
            ...(options?.referenceImages ?? []).map((image) => ({
              inlineData: {
                mimeType: image.mimeType,
                data: image.base64,
              },
            })),
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
      },
    };
  } else {
    // OpenAI-compatible proxy format (use chat completions)
    headers["Authorization"] = `Bearer ${apiKey}`;
    body = {
      model,
      messages: [
        {
          role: "user",
          content:
            options?.referenceImages && options.referenceImages.length > 0
              ? [
                  { type: "text", text: prompt },
                  ...options.referenceImages.map((image) => ({
                    type: "image_url",
                    image_url: {
                      url: `data:${image.mimeType};base64,${image.base64}`,
                    },
                  })),
                ]
              : prompt,
        },
      ],
      stream: false,
    };
  }

  const response = await requestAIEndpoint({
    method: "POST",
    headers,
    body: JSON.stringify(body),
    url: endpoint,
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw new AIHttpError(
      response.status,
      await getFormattedErrorMessageFromResponse(response, {
        operation: "Image generation",
        fallback: `Gemini image generation failed (${response.status})`,
        maxTextLength: 500,
      }),
    );
  }

  const result = await response.json<any>();

  // Handle different response formats
  // 处理不同的响应格式
  if (result.candidates) {
    // Native Gemini format
    const candidate = result.candidates[0];
    const parts = candidate?.content?.parts || [];

    const imagePart = parts.find((p: any) =>
      p.inlineData?.mimeType?.startsWith("image/"),
    );

    if (imagePart?.inlineData) {
      return {
        created: Date.now(),
        data: [
          {
            b64_json: imagePart.inlineData.data,
          },
        ],
      };
    }

    // Check if there's text response (might indicate an error or refusal)
    const textPart = parts.find((p: any) => p.text);
    if (textPart?.text) {
      console.warn("[generateImageGemini] Got text instead of image");
      throw new Error(
        `Model returned text instead of an image: ${textPart.text.slice(0, 200)}`,
      );
    }

    // No image in response
    console.error("[generateImageGemini] No image data in candidates");
    throw new Error(
      "Gemini response did not contain image data. Please ensure you are using a model that supports image generation.",
    );
  }

  if (result.choices) {
    // OpenAI-compatible format from proxy
    const content = result.choices[0]?.message?.content;

    // Check if content contains image URL or base64
    if (typeof content === "string") {
      // Try to extract URL if present
      const urlMatch = content.match(/https?:\/\/[^\s"'<>]+/i);
      if (urlMatch) {
        return {
          created: Date.now(),
          data: [{ url: urlMatch[0] }],
        };
      }
      // Check if it's base64
      if (
        content.startsWith("data:image/") ||
        content.match(/^[A-Za-z0-9+/=]{100,}/)
      ) {
        return {
          created: Date.now(),
          data: [
            { b64_json: content.replace(/^data:image\/[^;]+;base64,/, "") },
          ],
        };
      }

      // Content is text, not image - might be refusal or error
      console.warn("[generateImageGemini] Content is text, not image");
      throw new Error(
        `Model returned text instead of an image: ${content.slice(0, 300)}`,
      );
    }

    // Content might be array with image_url
    if (Array.isArray(result.choices[0]?.message?.content)) {
      const imgContent = result.choices[0].message.content.find(
        (c: any) => c.type === "image_url",
      );
      if (imgContent?.image_url?.url) {
        const url = imgContent.image_url.url;
        if (url.startsWith("data:image/")) {
          return {
            created: Date.now(),
            data: [{ b64_json: url.replace(/^data:image\/[^;]+;base64,/, "") }],
          };
        }
        return {
          created: Date.now(),
          data: [{ url }],
        };
      }
    }

    // Check for images array in message (some proxies use this format)
    // 检查 message.images 数组（某些代理使用此格式）
    const images = result.choices[0]?.message?.images;
    if (Array.isArray(images) && images.length > 0) {
      const firstImage = images[0];
      const imageUrl = firstImage?.image_url?.url || firstImage?.url;

      if (imageUrl) {
        if (imageUrl.startsWith("data:image/")) {
          return {
            created: Date.now(),
            data: [
              { b64_json: imageUrl.replace(/^data:image\/[^;]+;base64,/, "") },
            ],
          };
        }
        return {
          created: Date.now(),
          data: [{ url: imageUrl }],
        };
      }
    }

    // Content is null but no images found
    if (result.choices[0]?.message?.content === null) {
      console.error(
        "[generateImageGemini] content is null and no images found in message",
      );
    }
  }

  // If we got here, response format is unexpected
  console.error("[generateImageGemini] Unexpected response format");
  throw new Error(
    `Failed to extract image from response. Response format: ${JSON.stringify(result).slice(0, 500)}`,
  );
}

// FLUX (Black Forest Labs) API
async function generateImageFlux(
  apiKey: string,
  apiUrl: string,
  model: string,
  prompt: string,
  options?: { aspect_ratio?: string; n?: number },
): Promise<ImageGenerationResponse> {
  const endpoint = apiUrl.replace(/\/$/, "") + "/images/generations";

  const body: Record<string, any> = {
    prompt,
    model: model || "flux-pro-1.1",
    width: 1024,
    height: 1024,
  };

  // FLUX 使用 aspect_ratio
  // FLUX uses aspect_ratio
  if (options?.aspect_ratio) {
    const [w, h] = options.aspect_ratio.split(":").map(Number);
    if (w && h) {
      body.width = w > h ? 1024 : Math.round((1024 * w) / h);
      body.height = h > w ? 1024 : Math.round((1024 * h) / w);
    }
  }

  const response = await requestAIEndpoint({
    method: "POST",
    url: endpoint,
    headers: {
      "Content-Type": "application/json",
      "X-Key": apiKey,
    },
    body: JSON.stringify(body),
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw new AIHttpError(
      response.status,
      await getFormattedErrorMessageFromResponse(response, {
        operation: "Image generation",
        fallback: `FLUX image generation failed (${response.status})`,
      }),
    );
  }

  const result = await response.json<any>();
  return {
    created: Date.now(),
    data: [{ url: result.sample || result.url || result.image }],
  };
}

// Ideogram API
async function generateImageIdeogram(
  apiKey: string,
  apiUrl: string,
  model: string,
  prompt: string,
  options?: { aspect_ratio?: string; n?: number },
): Promise<ImageGenerationResponse> {
  const endpoint = apiUrl.replace(/\/$/, "") + "/generate";

  const body: Record<string, any> = {
    image_request: {
      prompt,
      model: model || "V_3",
      aspect_ratio: options?.aspect_ratio || "ASPECT_1_1",
    },
  };

  const response = await requestAIEndpoint({
    method: "POST",
    url: endpoint,
    headers: {
      "Content-Type": "application/json",
      "Api-Key": apiKey,
    },
    body: JSON.stringify(body),
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw new AIHttpError(
      response.status,
      await getFormattedErrorMessageFromResponse(response, {
        operation: "Image generation",
        fallback: `Ideogram image generation failed (${response.status})`,
      }),
    );
  }

  const result = await response.json<any>();
  const images = result.data || [];
  return {
    created: Date.now(),
    data: images.map((img: any) => ({ url: img.url })),
  };
}

// Recraft API
async function generateImageRecraft(
  apiKey: string,
  apiUrl: string,
  model: string,
  prompt: string,
  options?: { size?: string; n?: number },
): Promise<ImageGenerationResponse> {
  const endpoint = apiUrl.replace(/\/$/, "") + "/images/generations";

  const body: Record<string, any> = {
    prompt,
    model: model || "recraftv3",
    n: options?.n ?? 1,
  };

  if (options?.size) body.size = options.size;

  const response = await requestAIEndpoint({
    method: "POST",
    url: endpoint,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw new AIHttpError(
      response.status,
      await getFormattedErrorMessageFromResponse(response, {
        operation: "Image generation",
        fallback: `Recraft image generation failed (${response.status})`,
      }),
    );
  }

  const result = await response.json<any>();
  return {
    created: Date.now(),
    data: result.data || [{ url: result.image?.url }],
  };
}

// Replicate API
async function generateImageReplicate(
  apiKey: string,
  model: string,
  prompt: string,
  options?: { aspect_ratio?: string; n?: number },
): Promise<ImageGenerationResponse> {
  // Replicate 使用 predictions API
  // Replicate uses predictions API
  const endpoint = "https://api.replicate.com/v1/predictions";

  const body: Record<string, any> = {
    version: model, // Replicate 使用 model version / Replicate uses model version
    input: {
      prompt,
      num_outputs: options?.n ?? 1,
    },
  };

  if (options?.aspect_ratio) {
    body.input.aspect_ratio = options.aspect_ratio;
  }

  const response = await requestAIEndpoint({
    method: "POST",
    url: endpoint,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw new AIHttpError(
      response.status,
      await getFormattedErrorMessageFromResponse(response, {
        operation: "Image generation",
        fallback: `Replicate image generation failed (${response.status})`,
      }),
    );
  }

  const prediction = await response.json<any>();

  // Replicate 是异步的，需要轮询结果
  // Replicate is asynchronous, need to poll for results
  let result = prediction;
  while (result.status === "starting" || result.status === "processing") {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const pollResponse = await requestAIEndpoint({
      method: "GET",
      url: result.urls.get,
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
    if (!pollResponse.ok) {
      throw new AIHttpError(
        pollResponse.status,
        await getFormattedErrorMessageFromResponse(pollResponse, {
          operation: "Image generation",
          fallback: `Replicate image generation failed (${pollResponse.status})`,
        }),
      );
    }
    result = await pollResponse.json<any>();
  }

  if (result.status === "failed") {
    throw new Error(`Replicate image generation failed: ${result.error}`);
    // Replicate image generation failed
  }

  const outputs = Array.isArray(result.output)
    ? result.output
    : [result.output];
  return {
    created: Date.now(),
    data: outputs.map((url: string) => ({ url })),
  };
}

// Stability AI API
async function generateImageStability(
  apiKey: string,
  apiUrl: string,
  model: string,
  prompt: string,
  options?: { size?: string; n?: number },
): Promise<ImageGenerationResponse> {
  const endpoint =
    apiUrl.replace(/\/$/, "") +
    "/generation/" +
    (model || "stable-diffusion-xl-1024-v1-0") +
    "/text-to-image";

  const body: Record<string, any> = {
    text_prompts: [{ text: prompt, weight: 1 }],
    samples: options?.n ?? 1,
    steps: 30,
  };

  if (options?.size) {
    const [width, height] = options.size.split("x").map(Number);
    if (width && height) {
      body.width = width;
      body.height = height;
    }
  }

  const response = await requestAIEndpoint({
    method: "POST",
    url: endpoint,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    timeoutMs: AI_REQUEST_TIMEOUT_MS,
  });

  if (!response.ok) {
    throw new AIHttpError(
      response.status,
      await getFormattedErrorMessageFromResponse(response, {
        operation: "Image generation",
        fallback: `Stability AI image generation failed (${response.status})`,
      }),
    );
  }

  const result = await response.json<any>();
  return {
    created: Date.now(),
    data:
      result.artifacts?.map((art: any) => ({
        b64_json: art.base64,
      })) || [],
  };
}
