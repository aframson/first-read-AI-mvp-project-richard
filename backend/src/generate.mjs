// backend/src/generate.mjs
import OpenAI from "openai";
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand
} from "@aws-sdk/client-apigatewaymanagementapi";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

import { makeDraftPrompt } from "./prompts.mjs";

const s3 = new S3Client({});
const ssm = new SSMClient({});
let openai; // initialized on first invocation

// -----------------------------
// Paging & length targets
// -----------------------------
const WORDS_PER_PAGE = parseInt(process.env.WORDS_PER_PAGE || "1050", 10);
const DEFAULT_MIN_PAGES = parseInt(process.env.MIN_PAGES || "10", 10);

// -----------------------------
// Production hardening knobs
// -----------------------------
const MAX_ATTEMPTS = parseInt(process.env.RETRY_MAX_ATTEMPTS || "4", 10);
const BASE_BACKOFF_MS = parseInt(process.env.RETRY_BASE_MS || "400", 10);
const JITTER_MS = parseInt(process.env.RETRY_JITTER_MS || "200", 10);

// Model/token budgeting
const MODEL_MAX_TOKENS = parseInt(process.env.MODEL_MAX_CONTEXT_TOKENS || "128000", 10);
const HARD_MAX_OUTPUT_TOKENS = parseInt(process.env.MAX_OUTPUT_TOKENS || "10000", 10);

// -----------------------------
// Small helpers
// -----------------------------
async function post(client, connectionId, data) {
  const command = new PostToConnectionCommand({
    ConnectionId: connectionId,
    Data: Buffer.from(JSON.stringify(data))
  });
  await client.send(command);
}

function countWords(s) {
  return (s.match(/\b[\w’'-]+\b/g) || []).length;
}
function splitByMarkers(html) {
  return html.split(/<!--PAGE_BREAK-->/g);
}
function joinWithBreaks(segments) {
  return segments.join("<!--PAGE_BREAK-->");
}
function convertMarkersToBreaks(html) {
  return html.replaceAll("<!--PAGE_BREAK-->", '<div class="page-break"></div>');
}

function ensurePrintCss(fullHtml) {
  const styleBlock = `
<style>
  body { font: 11pt/1.5 system-ui, -apple-system, Segoe UI, Roboto, "Helvetica Neue", Arial, "Noto Sans", "Liberation Sans", sans-serif; color:#111; }
  h1,h2,h3 { margin: 1.2em 0 .5em; }
  ol { margin: 0 0 0 1.2em; }
  .page-break { page-break-after: always; }
  @page { margin: 1in; }
  @media screen { .page-break { border-top: 1px dashed #e5e7eb; margin: 28px 0; } }
</style>`.trim();

  const hasHead = /<head[\s>]/i.test(fullHtml);
  if (!hasHead) {
    const bodyContent = fullHtml.includes("<body") ? fullHtml : `<body>${fullHtml}</body>`;
    return `<!doctype html><html><head>${styleBlock}</head>${bodyContent}</html>`;
  }
  if (!/page-break-after\s*:\s*always/i.test(fullHtml)) {
    return fullHtml.replace(/<\/head>/i, `${styleBlock}\n</head>`);
  }
  return fullHtml;
}

// Extract just BODY content (for safe recomposition)
function extractBodyFragment(html) {
  const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (m) return m[1];
  return html
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<\/?html[^>]*>/gi, "")
    .replace(/<\/?head[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<\/?body[^>]*>/gi, "")
    .trim();
}

function wrapFullDoc(bodyHtml) {
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8"/>',
    '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
    "<title>Contract</title>",
    "<style>",
    '  body { font: 11pt/1.5 system-ui, -apple-system, Segoe UI, Roboto, "Helvetica Neue", Arial, "Noto Sans", "Liberation Sans", sans-serif; color:#111; }',
    "  h1,h2,h3 { margin: 1.2em 0 .5em; }",
    "  ol { margin: 0 0 0 1.2em; }",
    "  .page-break { page-break-after: always; }",
    "  @page { margin: 1in; }",
    "  @media screen { .page-break { border-top: 1px dashed #e5e7eb; margin: 28px 0; } }",
    "</style>",
    "</head>",
    "<body>",
    bodyHtml,
    "</body>",
    "</html>"
  ].join("");
}

async function getOpenAIKey() {
  const name = process.env.OPENAI_PARAM_NAME || "/firstread/openai/api_key";
  const res = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const val = res?.Parameter?.Value;
  if (!val) throw new Error("OpenAI key not found in SSM");
  return val;
}

// -----------------------------
// Production hardening: retries + token budgeting
// -----------------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Very rough, but fast: ~4 chars ≈ 1 token
function roughTokenEstimate(str = "") {
  return Math.ceil((str || "").length / 4);
}

function computeMaxOutputTokens({ messages, modelMax = MODEL_MAX_TOKENS, safetyCap = HARD_MAX_OUTPUT_TOKENS, margin = 1024 }) {
  const input = (messages || []).map((m) => m.content || "").join("");
  const estIn = roughTokenEstimate(input);
  const room = Math.max(512, modelMax - estIn - margin);
  return Math.min(room, safetyCap);
}

// Keep system + latest user + latest assistant for context-shrink on 400 context errors
function trimMessages(messages = []) {
  const system = messages.find((m) => m.role === "system");
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  return [system, lastUser, lastAssistant].filter(Boolean);
}

function isContextExceeded(err) {
  const code = err?.status || err?.code || err?.response?.status;
  const body = err?.response?.data || err?.error || err?.message || err?.toString?.();
  return code === 400 || /context|length|token|maximum|Too many tokens/i.test(String(body || ""));
}
function isRetriable(err) {
  const code = err?.status || err?.code || err?.response?.status;
  return code === 429 || (code >= 500 && code < 600) || isContextExceeded(err);
}

// Stream with retries/backoff + adaptive context shrinking and token caps
async function streamChatWithRetries({ client, model, messages, onDelta }) {
  let attempt = 0;
  let maxTokens = computeMaxOutputTokens({ messages });

  while (attempt++ < MAX_ATTEMPTS) {
    try {
      const resp = await client.chat.completions.create({
        model,
        messages,
        stream: true,
        temperature: 0.8,
        max_tokens: maxTokens
      });

      let full = "";
      for await (const chunk of resp) {
        const delta = chunk?.choices?.[0]?.delta?.content || "";
        if (delta) {
          await onDelta(delta);
          full += delta;
        }
      }
      return full; // success
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !isRetriable(err)) throw err;

      // Backoff + jitter
      const wait = Math.round(BASE_BACKOFF_MS * Math.pow(2, attempt - 1) + Math.random() * JITTER_MS);
      await sleep(wait);

      // Context too large → shrink & reduce max tokens, then retry
      if (isContextExceeded(err)) {
        messages = trimMessages(messages);
        maxTokens = Math.max(800, Math.floor(maxTokens * 0.6));
      }
    }
  }
  throw new Error("streamChatWithRetries: exhausted attempts");
}

// Single (non-stream) completion with retries/backoff + adaptive shrinking
async function chatOnceWithRetries({ client, model, messages }) {
  let attempt = 0;
  let maxTokens = computeMaxOutputTokens({ messages });

  while (attempt++ < MAX_ATTEMPTS) {
    try {
      const resp = await client.chat.completions.create({
        model,
        messages,
        stream: false,
        temperature: 0.8,
        max_tokens: maxTokens
      });
      return resp?.choices?.[0]?.message?.content || "";
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !isRetriable(err)) throw err;

      const wait = Math.round(BASE_BACKOFF_MS * Math.pow(2, attempt - 1) + Math.random() * JITTER_MS);
      await sleep(wait);

      if (isContextExceeded(err)) {
        messages = trimMessages(messages);
        maxTokens = Math.max(800, Math.floor(maxTokens * 0.6));
      }
    }
  }
  throw new Error("chatOnceWithRetries: exhausted attempts");
}

/* ========================================================================== */
/*                      STRICT WORD-BUDGET HTML SLICING                        */
/* ========================================================================== */

// Split into alternating "<tag>" and "text" tokens (preserve verbatim)
function tokenizeHtml(html = "") {
  return html.split(/(<[^>]+>)/g).filter(Boolean);
}

// Count words in plain text
function countWordsInText(s = "") {
  return (s.match(/\b[\w’'-]+\b/g) || []).length;
}

// Split a text token so words are isolated (kept in result via capture)
function splitTextAroundWords(txt = "") {
  return txt.split(/(\b[\w’'-]+\b)/g).filter(Boolean);
}

/**
 * Cap an HTML fragment to at most 'budget' words (without breaking tags).
 */
function capHtmlToWordBudget(html = "", budget = 350) {
  if (budget <= 0) return "";
  const tokens = tokenizeHtml(html);
  let out = "";
  let words = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^<[^>]+>$/.test(tok)) {
      out += tok; // tags don't count
      continue;
    }
    const parts = splitTextAroundWords(tok);
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      const isWord = /\b[\w’'-]+\b/.test(part);
      if (isWord) {
        if (words >= budget) return out.trimEnd();
        words++;
      }
      out += part;
    }
  }
  return out;
}

/**
 * Slice an entire HTML body into exactly 'targetPages' pages,
 * each with exactly 'budget' words (last page is also capped).
 * Inserts <!--PAGE_BREAK--> between pages.
 */
function splitHtmlByWordBudget(html = "", budget = 350, targetPages = 10) {
  if (budget <= 0) return html;
  const tokens = tokenizeHtml(html);

  let pages = [];
  let cur = "";
  let wordsOnPage = 0;
  let pageIndex = 0;

  function pushPage() {
    pages.push(cur);
    cur = "";
    wordsOnPage = 0;
    pageIndex++;
  }

  for (let i = 0; i < tokens.length && pageIndex < targetPages; i++) {
    const tok = tokens[i];

    if (/^<[^>]+>$/.test(tok)) {
      cur += tok; // copy tag
      continue;
    }

    const parts = splitTextAroundWords(tok);
    for (let j = 0; j < parts.length && pageIndex < targetPages; j++) {
      const part = parts[j];
      const isWord = /\b[\w’'-]+\b/.test(part);

      cur += part;
      if (isWord) {
        wordsOnPage++;
        if (pageIndex < targetPages - 1 && wordsOnPage >= budget) {
          pushPage(); // break between pages
        }
      }
    }
  }

  if (pageIndex < targetPages && cur.length > 0) {
    pages.push(cur);
    pageIndex++;
  }
  while (pages.length < targetPages) pages.push("");

  // Cap last page too to keep exact counts
  const lastIdx = pages.length - 1;
  pages[lastIdx] = capHtmlToWordBudget(pages[lastIdx], budget);

  return pages.join("<!--PAGE_BREAK-->");
}

/* ========================================================================== */
/*                                   Handler                                  */
/* ========================================================================== */

export const handler = async (event) => {
  const { domainName, stage, connectionId } = event.requestContext || {};
  const mgmt = new ApiGatewayManagementApiClient({ endpoint: `https://${domainName}/${stage}` });

  let body = {};
  try {
    body = JSON.parse(event.body || "{}");
  } catch {}
  const {
    action = "start",
    key,
    prompt: userPromptRaw,
    targetPages: targetPagesRaw
  } = body;

  // -------- Presign --------
  if (action === "presign") {
    if (!key) {
      await post(mgmt, connectionId, { type: "error", message: "Missing key for presign." });
      return { statusCode: 400, body: "Missing key" };
    }
    const bucket = process.env.OUTPUT_BUCKET;
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 600 });
    await post(mgmt, connectionId, { type: "presigned", key, s3Url: url });
    return { statusCode: 200, body: "Presigned" };
  }

  // -------- Stop --------
  if (action === "stop") {
    await post(mgmt, connectionId, { type: "status", value: "stopped" });
    return { statusCode: 200, body: "Stopped" };
  }

  // -------- Generate --------
  if (!openai) {
    try {
      const apiKey = await getOpenAIKey();
      openai = new OpenAI({ apiKey });
    } catch (e) {
      console.error("SSM / OpenAI init failed", e);
      await post(mgmt, connectionId, { type: "error", message: "Server init failed (SSM/OpenAI). Check logs." });
      return { statusCode: 500, body: "Init error" };
    }
  }

  const userPrompt = userPromptRaw || "Draft Terms of Service for a general SaaS provider.";
  if (userPrompt.length > 2000) {
    await post(mgmt, connectionId, { type: "error", message: "Prompt too long (2,000 char max)." });
    return { statusCode: 400, body: "Prompt too long" };
  }

  const targetPages = Math.max(3, Math.min(40, parseInt(targetPagesRaw || DEFAULT_MIN_PAGES, 10)));

  await post(mgmt, connectionId, { type: "status", value: "generating" });

  const draftMsgs = makeDraftPrompt(userPrompt, targetPages);
  let htmlBuffer = "";
  let lastSentPage = 0;
  let model = process.env.OPENAI_MODEL || "gpt-4.1-2025-04-14";

  async function streamWithModel(usingModel) {
    const streamed = await streamChatWithRetries({
      client: openai,
      model: usingModel,
      messages: draftMsgs,
      onDelta: async (delta) => {
        htmlBuffer += delta;

        // live page progress (prefer markers)
        const segments = splitByMarkers(htmlBuffer);
        let currentPages = segments.length;
        if (currentPages <= 1) {
          const words = countWords(htmlBuffer);
          currentPages = Math.max(1, Math.floor(words / WORDS_PER_PAGE) + 1);
        }
        if (currentPages > lastSentPage) {
          lastSentPage = currentPages;
          await post(mgmt, connectionId, { type: "page", value: Math.min(currentPages, targetPages) });
        }

        await post(mgmt, connectionId, { type: "delta", htmlChunk: delta });
      }
    });
    return streamed;
  }

  try {
    try {
      await streamWithModel(model);
    } catch (primaryErr) {
      console.error(`Model ${model} failed; attempting fallback`, primaryErr);
      // Same-model fallback retained
      await streamWithModel(model);
    }
  } catch (err) {
    console.error(err);
    await post(mgmt, connectionId, { type: "error", message: "Generation failed. Please try again." });
    return { statusCode: 500, body: "Error" };
  }

  /* ------------------------------------------------------------------------ */
  /*                  Post-process to EXACT pages (strict words)              */
  /* ------------------------------------------------------------------------ */
  let bodyFrag = extractBodyFragment(htmlBuffer);

  // If total words < required, request a top-up first so pages can be full.
  const totalWordsNow = countWords(bodyFrag.replace(/<[^>]+>/g, " "));
  const neededWords = targetPages * WORDS_PER_PAGE;

  if (totalWordsNow < neededWords) {
    const deficitPages = Math.ceil((neededWords - totalWordsNow) / WORDS_PER_PAGE);
    try {
      const topUpContent = await chatOnceWithRetries({
        client: openai,
        model,
        messages: [
          ...makeDraftPrompt(userPrompt, deficitPages),
          { role: "user", content: "Append ONLY body HTML, no <html>/<head>/<body>." },
          {
            role: "user",
            content: `Add at least ${deficitPages} additional pages of content as Appendices. Focus on elaborations, definitions, and examples aligned with the prior sections.`
          }
        ]
      });

      const more = extractBodyFragment(topUpContent || "");
      const moreClean = more
        .replace(/<!doctype[^>]*>/gi, "")
        .replace(/<\/?(html|head|body)[^>]*>/gi, "");
      bodyFrag = (bodyFrag + "\n" + moreClean).trim();
    } catch (e) {
      console.error("Top-up continuation failed", e);
      // continue with what we have
    }
  }

  // Re-slice by exact word budget (ignore any model-inserted breaks)
  const strictlySliced = splitHtmlByWordBudget(bodyFrag, WORDS_PER_PAGE, targetPages);

  // Convert markers and wrap
  const normalizedBody = convertMarkersToBreaks(strictlySliced);
  let finalHtml = wrapFullDoc(normalizedBody);
  finalHtml = ensurePrintCss(finalHtml);

  // authoritative page count = targetPages
  await post(mgmt, connectionId, { type: "page", value: targetPages });

  // Upload + presign
  const bucket = process.env.OUTPUT_BUCKET;
  const outKey = `contracts/${Date.now()}-${connectionId}.html`;

  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: outKey,
    Body: finalHtml,
    ContentType: "text/html; charset=utf-8"
  }));

  const presignedGetUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: bucket, Key: outKey }),
    { expiresIn: 600 }
  );

  await post(mgmt, connectionId, { type: "complete", key: outKey, s3Url: presignedGetUrl });
  await post(mgmt, connectionId, { type: "status", value: "complete" });
  return { statusCode: 200, body: "OK" };
};