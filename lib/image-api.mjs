import { ProxyAgent } from "undici";

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const APIMART_POLL_INTERVAL_MS = 4_000;
const READ_ONLY_RETRY_DELAYS_MS = [800, 1_600, 3_200, 5_000];
const VOLCENGINE_ARK_HOST = "ark.cn-beijing.volces.com";
const VOLCENGINE_ARK_IMAGE_PATH = "/api/v3/images/generations";
const APIMART_DEFAULT_MODEL = "gpt-image-2";
const APIMART_EXT_MODEL = "gpt-image-2.6-ext";

export function normalizeProxyUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error("网络代理地址不是有效的 URL。");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("网络代理仅支持 HTTP 或 HTTPS 地址。");
  }
  if (!url.hostname || !url.port) {
    throw new Error("网络代理地址需要包含主机和端口，例如 http://127.0.0.1:7897。");
  }
  return url.toString();
}

function describeProxy(value) {
  try {
    const url = new URL(normalizeProxyUrl(value));
    return `${url.protocol}//${url.hostname}:${url.port}`;
  } catch {
    return "已配置的代理";
  }
}

function createFetchContext(fetchImpl, proxyUrl) {
  const normalizedProxy = normalizeProxyUrl(proxyUrl);
  if (!normalizedProxy) {
    return {
      fetch: fetchImpl,
      proxyUsed: false,
      close: async () => {},
    };
  }

  const dispatcher = new ProxyAgent(normalizedProxy);
  return {
    fetch: (url, options = {}) =>
      fetchImpl(url, {
        ...options,
        dispatcher,
      }),
    proxyUsed: true,
    close: async () => {
      await dispatcher.destroy();
    },
  };
}

export function isNetworkError(error) {
  const code = String(error?.cause?.code || error?.code || "");
  const message = String(error?.message || "");
  return (
    /fetch failed|network|socket|connect/i.test(message) ||
    /ECONNREFUSED|ECONNRESET|ENETUNREACH|ENOTFOUND|ETIMEDOUT|UND_ERR_/i.test(code)
  );
}

async function fetchReadOnlyWithRetry(fetchImpl, url, options, readResponse) {
  let lastError;
  for (let attempt = 0; attempt <= READ_ONLY_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const response = await fetchImpl(url, options);
      if (
        attempt < READ_ONLY_RETRY_DELAYS_MS.length &&
        [408, 429, 502, 503, 504].includes(response.status)
      ) {
        await response.body?.cancel().catch(() => {});
        await abortableDelay(READ_ONLY_RETRY_DELAYS_MS[attempt], options.signal);
        continue;
      }
      return readResponse ? await readResponse(response) : response;
    } catch (error) {
      lastError = error;
      if (!isNetworkError(error) || attempt >= READ_ONLY_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await abortableDelay(READ_ONLY_RETRY_DELAYS_MS[attempt], options.signal);
    }
  }
  throw lastError;
}

function networkErrorCode(error) {
  return String(error?.cause?.code || error?.code || "").trim().toUpperCase();
}

function friendlyNetworkError(error, proxyUrl, action) {
  if (!isNetworkError(error)) return null;
  const code = networkErrorCode(error);
  const route = proxyUrl ? `（已配置代理 ${describeProxy(proxyUrl)}）` : "";
  if (code && !/ECONNREFUSED|ENETUNREACH|ENOTFOUND|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/.test(code)) {
    return `${action}时连接中断（${code}）${route}。`;
  }
  if (proxyUrl) {
    return `${action}失败：无法通过代理 ${describeProxy(proxyUrl)} 访问图片 API。请确认代理软件正在运行，或在“高级设置”中修改代理地址。`;
  }
  return `${action}失败：当前网络无法直连图片 API。请开启系统代理，或在“高级设置”中填写 HTTP 代理地址。`;
}

function parseHttpUrl(value, errorMessage) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw new Error(errorMessage);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(errorMessage);
  }
  return url;
}

export function isVolcengineSeedreamEndpoint(value) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  try {
    return new URL(raw).hostname.toLowerCase() === VOLCENGINE_ARK_HOST;
  } catch {
    return false;
  }
}

export function isApiMartEndpoint(value) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  try {
    const hostname = new URL(raw).hostname.toLowerCase();
    return [
      "api.apimart.ai",
      "api.aiuxu.com",
      "api.apib.ai",
      "api.aishuch.com",
    ].includes(hostname);
  } catch {
    return false;
  }
}

export function normalizeVolcengineSeedreamEndpoint(value) {
  const url = parseHttpUrl(value, "火山方舟豆包生图 API 地址不是有效的 URL。");
  if (url.hostname.toLowerCase() !== VOLCENGINE_ARK_HOST) {
    throw new Error("火山方舟豆包生图请使用 ark.cn-beijing.volces.com 官方地址。");
  }
  url.pathname = VOLCENGINE_ARK_IMAGE_PATH;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function assertVolcengineImageModel(model) {
  const requested = String(model || "").trim();
  if (/seedance/i.test(requested)) {
    throw new Error("Seedance 是视频模型，当前工具只支持豆包 Seedream 图片模型。");
  }
  if (!requested) {
    throw new Error("请选择豆包 Seedream 图片模型，或填写火山方舟 Endpoint ID。");
  }
  return requested;
}

async function responseToJson(response, action) {
  const raw = await response.text();
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  if (!response.ok) {
    const detail =
      payload?.detail ||
      payload?.error?.message ||
      payload?.message ||
      raw.slice(0, 500) ||
      "接口没有返回错误详情。";
    throw new Error(`${action}失败（HTTP ${response.status}）：${detail}`);
  }
  return payload;
}

function abortableDelay(ms, signal) {
  signal?.throwIfAborted();
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const error = new Error("请求已取消。");
      error.name = "AbortError";
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function providerPricingEndpoint(endpoint) {
  const url = new URL(normalizeImageEndpoint(endpoint));
  url.pathname = "/api/pricing";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function imageEndpointTypes(item) {
  return Array.isArray(item?.supported_endpoint_types)
    ? item.supported_endpoint_types.map((value) => String(value).toLowerCase())
    : [];
}

async function inspectProviderImageCompatibility({
  endpoint,
  model,
  routedFetch,
  signal,
}) {
  const requestedModel = String(model || "").trim();
  if (!requestedModel) return null;

  try {
    const response = await routedFetch(providerPricingEndpoint(endpoint), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "follow",
      signal,
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (!Array.isArray(payload?.data)) return null;

    const current = payload.data.find(
      (item) => String(item?.model_name || "").trim() === requestedModel,
    );
    if (!current || imageEndpointTypes(current).includes("image-generation")) {
      return null;
    }

    const replacement = payload.data.find((item) =>
      imageEndpointTypes(item).includes("image-generation"),
    );
    return {
      requestedModel,
      recommendedModel: String(replacement?.model_name || "").trim(),
    };
  } catch {
    // Many OpenAI-compatible providers do not expose public capability metadata.
    return null;
  }
}

export function normalizeImageEndpoint(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    throw new Error("请填写图片生成 API 地址。");
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("图片生成 API 地址不是有效的 URL。");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("图片生成 API 仅支持 http 或 https。");
  }

  if (url.hostname.toLowerCase() === VOLCENGINE_ARK_HOST) {
    return normalizeVolcengineSeedreamEndpoint(url.toString());
  }

  const pathname = url.pathname.replace(/\/+$/, "");
  if (!/\/images\/generations$/i.test(pathname)) {
    url.pathname = `${pathname}/images/generations`.replace(/\/{2,}/g, "/");
  } else {
    url.pathname = pathname;
  }
  return url.toString();
}

export function deriveImageEditEndpoint(endpoint, explicitEditEndpoint = "") {
  const explicit = String(explicitEditEndpoint || "").trim();
  if (explicit) {
    let url;
    try {
      url = new URL(explicit);
    } catch {
      throw new Error("参考图编辑 API 地址不是有效的 URL。");
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("参考图编辑 API 仅支持 http 或 https。");
    }
    return url.toString();
  }

  const url = new URL(normalizeImageEndpoint(endpoint));
  url.pathname = url.pathname.replace(/\/images\/generations$/i, "/images/edits");
  url.search = "";
  return url.toString();
}

export function deriveTestEndpoint(endpoint, explicitTestEndpoint = "") {
  const explicit = String(explicitTestEndpoint || "").trim();
  if (explicit) {
    const url = new URL(explicit);
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error("检测地址仅支持 http 或 https。");
    }
    return url.toString();
  }

  const url = new URL(normalizeImageEndpoint(endpoint));
  url.pathname = url.pathname.replace(/\/images\/generations$/i, "/models");
  url.search = "";
  return url.toString();
}

export function buildSlidePrompt({
  pageNumber,
  pageText,
  visualPrompt,
  globalPrompt = "",
  hasReferenceImage = false,
  referenceMode = "composition",
  referenceInstruction = "",
}) {
  const copy = String(pageText || "").trim();
  const visual = String(visualPrompt || "").trim();
  const global = String(globalPrompt || "").trim();
  const reference = String(referenceInstruction || "").trim();
  const referenceModeText = {
    elements: "提取参考图中与本页要求有关的主体、物件、纹理或品牌特征，重新组织成新的页面画面。",
    style: "参考其配色、材质、光影与设计语言，但不要照搬原图版式。",
    composition:
      "把参考图作为视觉灵感而不是待粘贴素材：先理解其构图节奏、配色、主体元素、材质和光影，再根据本页内容重新设计主体、信息层级与文字位置，创作一张新的 16:9 页面。保持视觉语言相近，但不要简单拉伸、拼贴、描摹或原样复制。",
  };

  if (!copy && !visual) {
    throw new Error(`第 ${pageNumber} 页缺少文字或画面提示词。`);
  }

  return [
    `请生成一张完整的 PPT 第 ${pageNumber} 页画面。`,
    "画布必须为 16:9 横版、全出血构图，适合作为整页幻灯片背景。",
    "画面中不要出现页码、模型水印、编辑器边框、裁切线或与要求无关的文字。",
    global ? `整套 PPT 的统一视觉规范：\n${global}` : "",
    visual ? `本页画面、布局与设计要求：\n${visual}` : "",
    hasReferenceImage
      ? [
          "本次请求附带一张视觉参考图。请先理解参考图中的主体、元素、配色、材质和构图，再按以下规则生成新的完整页面：",
          referenceModeText[referenceMode] || referenceModeText.elements,
          reference ? `用户指定的参考要求：\n${reference}` : "",
          "参考图原有文字只用于理解画面，不要复制；不要复用参考图中的 Logo、水印、平台标识和原始排版，并以本页要求的新文字和原创构图替换。",
        ]
          .filter(Boolean)
          .join("\n")
      : "",
    copy
      ? [
          "本页需要呈现的文字如下。请逐字准确呈现，不要改写、补充或遗漏：",
          "<<<文字开始>>>",
          copy,
          "<<<文字结束>>>",
        ].join("\n")
      : "本页不需要出现任何文字。",
    "重要：所有关键内容保持在画面四周 5% 的安全区域内，确保后续居中裁切为 16:9 时不丢失。",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function decodeBase64Image(base64, mimeType = "image/png") {
  const clean = String(base64 || "").replace(/^data:[^;]+;base64,/, "");
  if (!clean) return null;
  return `data:${mimeType};base64,${clean}`;
}

export function extractImageCandidate(payload) {
  const firstData = payload?.data?.[0];
  const firstImage = payload?.images?.[0];
  const firstOutput = payload?.output?.[0];
  const resultImage =
    payload?.data?.result?.images?.[0] ||
    payload?.result?.images?.[0] ||
    firstData?.result?.images?.[0];
  const candidate =
    firstData?.b64_json ||
    firstData?.base64 ||
    firstData?.url ||
    firstImage?.b64_json ||
    firstImage?.base64 ||
    firstImage?.url ||
    firstOutput?.image_base64 ||
    firstOutput?.b64_json ||
    resultImage?.url ||
    resultImage?.image ||
    payload?.result?.url ||
    payload?.result?.image ||
    payload?.data?.url ||
    payload?.data?.image ||
    payload?.image_base64 ||
    payload?.b64_json ||
    payload?.image ||
    payload?.url;

  const normalizedCandidate = Array.isArray(candidate) ? candidate[0] : candidate;
  if (!normalizedCandidate) return null;
  if (/^https?:\/\//i.test(normalizedCandidate) || /^data:image\//i.test(normalizedCandidate)) {
    return normalizedCandidate;
  }
  return decodeBase64Image(normalizedCandidate, payload?.mime_type || "image/png");
}

function assertImageSize(buffer) {
  if (!buffer.length) throw new Error("图片接口返回了空文件。");
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error("图片文件超过 30 MB，已停止处理。");
  }
}

async function remoteImageToDataUrl(url, fetchImpl, signal) {
  try {
    return await fetchReadOnlyWithRetry(fetchImpl, url, {
      method: "GET",
      redirect: "follow",
      signal,
    }, async (response) => {
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`取回图片失败（HTTP ${response.status}）。服务商已返回图片链接，请先查找原图，重新生成可能再次扣费。`);
      }
      const contentType = (response.headers.get("content-type") || "image/png").split(";")[0];
      if (!contentType.startsWith("image/")) {
        await response.body?.cancel().catch(() => {});
        throw new Error("图片接口返回的 URL 不是图片内容。");
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      assertImageSize(buffer);
      return `data:${contentType};base64,${buffer.toString("base64")}`;
    });
  } catch (error) {
    error.imageDownload = true;
    throw error;
  }
}

function dataUrlToImageFile(dataUrl, originalName = "reference-image") {
  const match = String(dataUrl || "").match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/s);
  if (!match) {
    throw new Error("参考图格式无效，仅支持 PNG、JPG 或 WebP。");
  }

  const buffer = Buffer.from(match[2], "base64");
  assertImageSize(buffer);
  const extension = match[1] === "image/jpeg" ? "jpg" : match[1].split("/")[1];
  const safeStem = String(originalName || "reference-image")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return {
    blob: new Blob([buffer], { type: match[1] }),
    filename: `${safeStem || "reference-image"}.${extension}`,
  };
}

function appendFormValue(form, key, value) {
  if (value == null || value === "") return;
  if (Array.isArray(value)) {
    value.forEach((item) => appendFormValue(form, key, item));
    return;
  }
  form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
}

function normalizeApiMartBase(endpoint) {
  const url = new URL(normalizeImageEndpoint(endpoint));
  url.pathname = url.pathname.replace(/\/images\/generations$/i, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function apiMartTaskEndpoint(endpoint, taskId) {
  return `${normalizeApiMartBase(endpoint)}/tasks/${encodeURIComponent(taskId)}`;
}

function apiMartUploadEndpoint(endpoint) {
  return `${normalizeApiMartBase(endpoint)}/uploads/images`;
}

function apiMartAspectRatio(value, ext) {
  const requested = String(value || "").trim().toLowerCase();
  if (/^(?:auto|1:1|3:2|2:3|4:3|3:4|5:4|4:5|16:9|9:16|21:9)$/.test(requested)) {
    return requested;
  }
  if (!ext && /^(?:2:1|1:2|3:1|1:3|9:21)$/.test(requested)) {
    return requested;
  }
  return "16:9";
}

function apiMartResolution(value) {
  const requested = String(value || "").trim().toLowerCase();
  return /^(?:1k|2k|4k)$/.test(requested) ? requested : "1k";
}

function apiMartModel(existingTask, requestedModel) {
  const stored = String(existingTask?.productId || "").replace(/^apimart:/i, "");
  return stored || String(requestedModel || "").trim() || APIMART_DEFAULT_MODEL;
}

function markApiMartTaskPending(error, taskId, model, { final = false } = {}) {
  error.taskPending = !final;
  error.taskFinal = final;
  error.taskId = taskId;
  error.taskProductId = `apimart:${model}`;
  return error;
}

async function generateApiMartImage(
  {
    endpoint,
    apiKey,
    model,
    apiMartVersion,
    size,
    quality,
    prompt,
    extraBody = {},
    extraHeaders = {},
    referenceImageDataUrl = "",
    referenceImageName = "",
  },
  {
    routedFetch,
    signal,
    pollIntervalMs,
    existingTask = null,
    onTaskSubmitted = null,
  },
) {
  const selectedModel = apiMartModel(existingTask, model);
  const ext = selectedModel.toLowerCase() === APIMART_EXT_MODEL;
  const authorization = apiKey
    ? { authorization: `Bearer ${String(apiKey).trim()}` }
    : {};
  const jsonHeaders = {
    accept: "application/json",
    ...extraHeaders,
    "content-type": "application/json",
    ...authorization,
  };
  const {
    response_format: _ignoredResponseFormat,
    resolution: configuredResolution,
    ...providerBody
  } = extraBody;
  const payload = {
    ...providerBody,
    model: selectedModel,
    prompt,
    n: 1,
    size: apiMartAspectRatio(size, ext),
    resolution: apiMartResolution(configuredResolution),
  };
  if (ext) {
    payload.version = apiMartVersion || payload.version || "sunburst";
    payload.quality = quality || payload.quality || "max";
    payload.complexity = payload.complexity || "high";
  } else if (/-official$/i.test(selectedModel) && quality) {
    payload.quality = quality;
  } else {
    delete payload.quality;
  }

  let taskId = String(existingTask?.taskId || "").trim();
  if (!taskId && referenceImageDataUrl && ext) {
    payload.image_urls = [referenceImageDataUrl];
  } else if (!taskId && referenceImageDataUrl) {
    const form = new FormData();
    const { blob, filename } = dataUrlToImageFile(
      referenceImageDataUrl,
      referenceImageName,
    );
    form.append("file", blob, filename);
    const uploadHeaders = { accept: "application/json", ...extraHeaders, ...authorization };
    for (const key of Object.keys(uploadHeaders)) {
      if (key.toLowerCase() === "content-type") delete uploadHeaders[key];
    }
    const uploadResponse = await routedFetch(apiMartUploadEndpoint(endpoint), {
      method: "POST",
      headers: uploadHeaders,
      body: form,
      signal,
    });
    const uploaded = await responseToJson(uploadResponse, "APIMart 参考图上传");
    const uploadedUrl = uploaded?.url || uploaded?.data?.url;
    if (!/^https?:\/\//i.test(String(uploadedUrl || ""))) {
      throw new Error("参考图上传成功，但 APIMart 没有返回可访问的图片 URL。");
    }
    payload.image_urls = [uploadedUrl];
  }

  if (!taskId) {
    const submitResponse = await routedFetch(normalizeImageEndpoint(endpoint), {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(payload),
      signal,
    });
    const submitted = await responseToJson(submitResponse, "APIMart 生图任务提交");
    const immediateCandidate = extractImageCandidate(submitted);
    if (immediateCandidate) {
      return /^https?:\/\//i.test(immediateCandidate)
        ? remoteImageToDataUrl(immediateCandidate, routedFetch, signal)
        : immediateCandidate;
    }
    taskId = String(
      submitted?.data?.[0]?.task_id ||
        submitted?.data?.task_id ||
        submitted?.task_id ||
        "",
    ).trim();
    if (!taskId) throw new Error("APIMart 已响应，但没有返回生图任务 ID。");
    if (typeof onTaskSubmitted === "function") {
      await onTaskSubmitted({ taskId, productId: `apimart:${selectedModel}` });
    }
  }

  let consecutiveNetworkFailures = 0;
  while (!signal.aborted) {
    try {
      await abortableDelay(pollIntervalMs, signal);
      const pollResponse = await routedFetch(apiMartTaskEndpoint(endpoint, taskId), {
        method: "GET",
        headers: jsonHeaders,
        signal,
      });
      const polled = await responseToJson(pollResponse, "APIMart 生图任务查询");
      consecutiveNetworkFailures = 0;
      const candidate = extractImageCandidate(polled);
      if (candidate) {
        return /^https?:\/\//i.test(candidate)
          ? await remoteImageToDataUrl(candidate, routedFetch, signal)
          : candidate;
      }
      const status = String(
        polled?.data?.status || polled?.status || polled?.data?.[0]?.status || "",
      ).toLowerCase();
      if (["processing", "pending", "queued", "submitted", "running"].includes(status)) {
        continue;
      }
      const detail = polled?.data?.error?.message || polled?.error?.message ||
        polled?.detail || polled?.message;
      if (["failed", "error", "cancelled", "canceled"].includes(status)) {
        throw markApiMartTaskPending(
          new Error(`APIMart 生图任务失败：${detail || "上游没有返回失败详情。"}`),
          taskId,
          selectedModel,
          { final: true },
        );
      }
      throw markApiMartTaskPending(
        new Error(
          `APIMart 生图任务返回了无法识别的状态${status ? `（${status}）` : ""}：${detail || "没有图片 URL。"}`,
        ),
        taskId,
        selectedModel,
      );
    } catch (error) {
      if (error?.taskFinal || error?.taskPending) throw error;
      if (!error.imageDownload && isNetworkError(error) && consecutiveNetworkFailures < 5) {
        consecutiveNetworkFailures += 1;
        continue;
      }
      throw markApiMartTaskPending(error, taskId, selectedModel);
    }
  }

  const abortError = new Error("APIMart 生图任务已取消。");
  abortError.name = "AbortError";
  throw markApiMartTaskPending(abortError, taskId, selectedModel);
}

async function responseToImageDataUrl(response, fetchImpl, signal) {
  let raw;
  try {
    raw = await response.text();
  } catch (error) {
    error.imageResponseRead = true;
    error.imageRequestId = response.headers.get("x-request-id");
    throw error;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail =
      payload?.error?.message ||
      payload?.message ||
      raw.slice(0, 500) ||
      "接口没有返回错误详情。";
    throw new Error(`图片生成失败（HTTP ${response.status}）：${detail}`);
  }

  const candidate = extractImageCandidate(payload);
  if (!candidate) {
    throw new Error("图片接口响应中没有找到 URL 或 Base64 图片。");
  }
  if (/^https?:\/\//i.test(candidate)) {
    return remoteImageToDataUrl(candidate, fetchImpl, signal);
  }

  const match = candidate.match(/^data:(image\/[^;]+);base64,(.+)$/s);
  if (!match) throw new Error("图片接口返回的 Base64 格式无效。");
  const buffer = Buffer.from(match[2], "base64");
  assertImageSize(buffer);
  return candidate;
}

export async function generateSlideImage(
  {
    endpoint,
    editEndpoint,
    apiKey,
    model,
    apiMartVersion,
    size,
    quality,
    prompt,
    extraBody = {},
    extraHeaders = {},
    proxyUrl = "",
    referenceImageDataUrl = "",
    referenceImageName = "",
  },
  {
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = APIMART_POLL_INTERVAL_MS,
    existingTask = null,
    onTaskSubmitted = null,
  } = {},
) {
  const hasReferenceImage = Boolean(referenceImageDataUrl);
  const url = hasReferenceImage
    ? deriveImageEditEndpoint(endpoint, editEndpoint)
    : normalizeImageEndpoint(endpoint);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchContext = createFetchContext(fetchImpl, proxyUrl);
  const routedFetch = fetchContext.fetch;

  try {
    if (isVolcengineSeedreamEndpoint(endpoint)) {
      const requestedModel = assertVolcengineImageModel(model);
      const body = {
        ...extraBody,
        model: requestedModel,
        prompt,
        size: String(size || "2560x1440").trim(),
        sequential_image_generation: "disabled",
        stream: false,
        response_format: extraBody.response_format || "b64_json",
      };
      delete body.n;
      delete body.quality;
      delete body.product_id;
      if (referenceImageDataUrl) body.image = [referenceImageDataUrl];

      const headers = {
        "content-type": "application/json",
        accept: "application/json",
        ...extraHeaders,
      };
      if (apiKey) headers.authorization = `Bearer ${String(apiKey).trim()}`;

      const response = await routedFetch(normalizeVolcengineSeedreamEndpoint(endpoint), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return await responseToImageDataUrl(response, routedFetch, controller.signal);
    }

    if (isApiMartEndpoint(endpoint)) {
      if (existingTask?.taskId && !/^apimart:/i.test(existingTask.productId)) {
        throw new Error("该任务不属于 APIMart，请重新生成。");
      }
      return await generateApiMartImage(
        {
          endpoint,
          apiKey,
          model,
          apiMartVersion,
          size,
          quality,
          prompt,
          extraBody,
          extraHeaders,
          referenceImageDataUrl,
          referenceImageName,
        },
        {
          routedFetch,
          signal: controller.signal,
          pollIntervalMs,
          existingTask,
          onTaskSubmitted,
        },
      );
    }

    if (hasReferenceImage) {
      const form = new FormData();
      const { blob, filename } = dataUrlToImageFile(
        referenceImageDataUrl,
        referenceImageName,
      );
      const fields = {
        ...extraBody,
        prompt,
        n: 1,
      };
      if (model) fields.model = String(model).trim();
      if (size) fields.size = String(size).trim();
      if (quality) fields.quality = quality;
      Object.entries(fields).forEach(([key, value]) => appendFormValue(form, key, value));
      form.append("image[]", blob, filename);

      const headers = {
        accept: "application/json",
        ...extraHeaders,
      };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "content-type") delete headers[key];
      }
      if (apiKey) headers.authorization = `Bearer ${String(apiKey).trim()}`;

      const response = await routedFetch(url, {
        method: "POST",
        headers,
        body: form,
        signal: controller.signal,
      });
      return await responseToImageDataUrl(response, routedFetch, controller.signal);
    }

    const body = {
      ...extraBody,
      prompt,
      n: 1,
      response_format: extraBody.response_format || "b64_json",
    };
    if (model) body.model = String(model).trim();
    if (size) body.size = String(size).trim();
    if (quality) body.quality = quality;

    const headers = {
      "content-type": "application/json",
      accept: "application/json",
      ...extraHeaders,
    };
    if (apiKey) headers.authorization = `Bearer ${String(apiKey).trim()}`;

    const response = await routedFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return await responseToImageDataUrl(response, routedFetch, controller.signal);
  } catch (error) {
    const requestId = error.imageRequestId ? ` 请求 ID ${error.imageRequestId}。` : "";
    const billingHint = error.taskPending
      ? ""
      : " 请先到服务商后台核对本次任务和扣费。重新生成可能再次扣费。";
    if (error?.name === "AbortError") {
      const stage = error.imageDownload ? "取回图片" : "图片生成";
      const timeoutError = new Error(
        `${stage}超时（${Math.round(timeoutMs / 1000)} 秒）。${requestId}${billingHint}`,
      );
      timeoutError.code = "IMAGE_API_TIMEOUT";
      timeoutError.taskPending = Boolean(error?.taskPending);
      timeoutError.taskId = error?.taskId;
      timeoutError.taskProductId = error?.taskProductId;
      throw timeoutError;
    }
    const stage = error.imageDownload
      ? "取回图片"
      : error.imageResponseRead
        ? "读取生图响应"
        : error.taskPending
          ? "查询生图任务"
          : "图片生成";
    const networkMessage = friendlyNetworkError(error, proxyUrl, stage);
    if (networkMessage) {
      const resultHint = error.imageDownload
        ? " 服务商已返回图片链接。"
        : " 工具暂未取得图片。";
      const networkError = new Error(
        `${networkMessage}${resultHint}${requestId}${billingHint}`,
        { cause: error },
      );
      networkError.code = "IMAGE_API_NETWORK";
      networkError.taskPending = Boolean(error?.taskPending);
      networkError.taskId = error?.taskId;
      networkError.taskProductId = error?.taskProductId;
      throw networkError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    try {
      await fetchContext.close();
    } catch {
      // The request result is more useful than a late proxy cleanup error.
    }
  }
}

export async function testImageApiConnection(
  {
    endpoint,
    testEndpoint,
    apiKey,
    model = "",
    extraHeaders = {},
    proxyUrl = "",
  },
  { fetchImpl = fetch, timeoutMs = 15_000 } = {},
) {
  const volcengineSeedream = isVolcengineSeedreamEndpoint(endpoint);
  if (volcengineSeedream) {
    if (!String(apiKey || "").trim()) {
      throw new Error("请填写火山方舟 API Key。");
    }
    assertVolcengineImageModel(model);
  }
  const url = deriveTestEndpoint(endpoint, testEndpoint);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const fetchContext = createFetchContext(fetchImpl, proxyUrl);
  const routedFetch = fetchContext.fetch;

  try {
    const headers = {
      accept: "application/json",
      ...extraHeaders,
    };
    if (apiKey) headers.authorization = `Bearer ${String(apiKey).trim()}`;

    const requestOptions = {
      method: "GET",
      headers,
      redirect: "follow",
      signal: controller.signal,
    };
    let response;
    try {
      response = await routedFetch(url, requestOptions);
    } catch (error) {
      if (error?.name === "AbortError" || !isNetworkError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400));
      response = await routedFetch(url, requestOptions);
    }
    const latencyMs = Date.now() - startedAt;

    if ([401, 403].includes(response.status)) {
      throw new Error(`鉴权失败（HTTP ${response.status}），请检查 API Key 或请求头。`);
    }
    if (response.status >= 500) {
      throw new Error(`API 服务异常（HTTP ${response.status}）。`);
    }
    if (response.ok) {
      if (volcengineSeedream) {
        return {
          ok: true,
          verified: true,
          status: response.status,
          latencyMs,
          endpoint: url,
          proxyUsed: fetchContext.proxyUsed,
          providerMode: "volcengine-seedream",
          adjustedEndpoint: normalizeVolcengineSeedreamEndpoint(endpoint),
          adjustedSize: "2560x1440",
          message: `火山方舟 API Key 检测通过，已启用豆包 Seedream 图片生成与参考图生图；不会调用 Seedance 视频模型。`,
        };
      }
      if (isApiMartEndpoint(endpoint)) {
        const selectedModel = String(model || "").trim() || APIMART_DEFAULT_MODEL;
        return {
          ok: true,
          verified: true,
          status: response.status,
          latencyMs,
          endpoint: url,
          proxyUsed: fetchContext.proxyUsed,
          providerMode: "apimart",
          adjustedEndpoint: normalizeApiMartBase(endpoint),
          adjustedModel: selectedModel,
          adjustedSize: "16:9",
          message: `APIMart 地址与 Key 鉴权通过，已配置 ${selectedModel}；生成时会自动提交异步任务并取回图片。`,
        };
      }
      const compatibility = await inspectProviderImageCompatibility({
        endpoint,
        model,
        routedFetch,
        signal: controller.signal,
      });
      if (compatibility?.recommendedModel) {
        const recommendedSize = /^gpt-image-/i.test(compatibility.recommendedModel)
          ? "1536x1024"
          : "";
        return {
          ok: true,
          verified: true,
          status: response.status,
          latencyMs,
          endpoint: url,
          proxyUsed: fetchContext.proxyUsed,
          adjustedModel: compatibility.recommendedModel,
          adjustedSize: recommendedSize,
          message: `API 地址和 Key 正常。该平台的 ${compatibility.requestedModel} 未开放图片生成端点，已识别到可用生图模型 ${compatibility.recommendedModel}。`,
        };
      }
      return {
        ok: true,
        verified: true,
        status: response.status,
        latencyMs,
        endpoint: url,
        proxyUsed: fetchContext.proxyUsed,
        message: `连接成功，鉴权与模型接口均已响应（${latencyMs} ms）${fetchContext.proxyUsed ? "，已使用网络代理" : "，当前为直连"}。`,
      };
    }

    return {
      ok: true,
      verified: false,
      status: response.status,
      latencyMs,
      endpoint: url,
      proxyUsed: fetchContext.proxyUsed,
      providerMode: volcengineSeedream ? "volcengine-seedream" : "openai-compatible",
      adjustedEndpoint: volcengineSeedream
        ? normalizeVolcengineSeedreamEndpoint(endpoint)
        : undefined,
      adjustedSize: volcengineSeedream ? "2560x1440" : undefined,
      message: volcengineSeedream
        ? `已识别火山方舟豆包生图地址（HTTP ${response.status}），但该地址未提供无费用的标准模型检测结果。配置可以保存，请由学员使用自己的 Key 实际生成一页验证；工具只会调用 Seedream 图片模型。`
        : `服务器可以访问（HTTP ${response.status}，${fetchContext.proxyUsed ? "已使用网络代理" : "当前为直连"}），但未提供标准模型检测接口；请用实际生成做最终验证。`,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`连接检测超时（${Math.round(timeoutMs / 1000)} 秒）。`);
    }
    const networkMessage = friendlyNetworkError(error, proxyUrl, "连接检测");
    if (networkMessage) throw new Error(networkMessage);
    throw error;
  } finally {
    clearTimeout(timer);
    try {
      await fetchContext.close();
    } catch {
      // The request result is more useful than a late proxy cleanup error.
    }
  }
}
