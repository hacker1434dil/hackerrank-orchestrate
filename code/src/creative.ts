import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Type, createPartFromUri } from '@google/genai';
import type { AdRecord, CreativeInspectionResult, TokenUsageEntry } from './types.js';

export function loadEnvFiles(): void {
  const load = (process as unknown as { loadEnvFile?: (p?: string) => void }).loadEnvFile;
  if (typeof load !== 'function') return;
  for (const name of ['.env.local', '.env']) {
    const full = path.resolve(process.cwd(), name);
    if (fs.existsSync(full)) {
      try {
        load(full);
      } catch {
        // Ignore unreadable or malformed env files
      }
    }
  }
}

export function getGeminiApiKey(): string | undefined {
  loadEnvFiles();
  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  return key && key.trim() ? key.trim() : undefined;
}

export function createGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set in environment variables or .env.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

let globalCooldownUntil = 0;
let rateGateChain: Promise<void> = Promise.resolve();

async function waitForRateGate(skipRpmDelay = false): Promise<void> {
  const rpm = skipRpmDelay ? 0 : Number(process.env.GEMINI_RPM || 0);
  const prev = rateGateChain;
  let release!: () => void;
  rateGateChain = new Promise<void>((res) => {
    release = res;
  });
  await prev;
  try {
    const now = Date.now();
    if (globalCooldownUntil > now) {
      await new Promise((r) => setTimeout(r, globalCooldownUntil - now));
    }
    if (rpm > 0) {
      const spacingMs = Math.ceil(60000 / rpm);
      await new Promise((r) => setTimeout(r, spacingMs));
    }
  } finally {
    release();
  }
}

function parseRetryDelayMs(msg: string): number | null {
  const retryInMatch = msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (retryInMatch) {
    return Math.ceil(Number(retryInMatch[1]) * 1000) + 1500;
  }
  const retryDelayMatch = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryDelayMatch) {
    return Math.ceil(Number(retryDelayMatch[1]) * 1000) + 1500;
  }
  return null;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 12,
  baseDelayMs = 2000,
  skipRpmDelay = false
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await waitForRateGate(skipRpmDelay);
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const is429 = msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED');
      const isRetryable =
        is429 ||
        msg.includes('500') ||
        msg.includes('502') ||
        msg.includes('503') ||
        msg.includes('504') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('fetch failed') ||
        msg.includes('ETIMEDOUT');
      const parsedDelay = parseRetryDelayMs(msg);
      const isDailyQuota =
        msg.includes('GenerateRequestsPerDay') ||
        msg.includes('per day limit') ||
        (parsedDelay !== null && parsedDelay > 180_000);
      if (!isRetryable || isDailyQuota || attempt === maxRetries) {
        throw err;
      }
      const jitter = Math.random() * 1000;
      const delay = parsedDelay ?? Math.min(60000, baseDelayMs * Math.pow(2, attempt)) + jitter;
      if (is429) {
        globalCooldownUntil = Math.max(globalCooldownUntil, Date.now() + delay);
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

export class CreativeInspector {
  private readonly cachePath: string;
  private readonly cache = new Map<string, CreativeInspectionResult>();
  private readonly inFlight = new Map<string, Promise<CreativeInspectionResult>>();

  constructor(
    private readonly datasetDir: string,
    cacheDir = path.resolve(process.cwd(), 'code', '.cache')
  ) {
    fs.mkdirSync(cacheDir, { recursive: true });
    this.cachePath = path.join(cacheDir, 'creative_cache.json');
    this.loadCache();
  }

  private loadCache(): void {
    if (!fs.existsSync(this.cachePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8')) as Record<string, CreativeInspectionResult>;
      for (const [k, v] of Object.entries(raw)) {
        this.cache.set(k, v);
      }
    } catch {
      // Ignore corrupt cache file and rebuild cleanly
    }
  }

  private saveCache(): void {
    const obj: Record<string, CreativeInspectionResult> = {};
    for (const [k, v] of this.cache.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(this.cachePath, JSON.stringify(obj, null, 2), 'utf-8');
  }

  computeAdMediaHash(ad: AdRecord): string {
    const hash = crypto.createHash('sha256');
    hash.update(ad.ad_id);
    hash.update('|');
    hash.update(ad.ad_copy);
    hash.update('|');
    hash.update(ad.cta);
    for (const rel of ad.media_files) {
      const full = path.join(this.datasetDir, rel);
      hash.update('|');
      hash.update(rel);
      if (fs.existsSync(full)) {
        hash.update(fs.readFileSync(full));
      }
    }
    return hash.digest('hex').slice(0, 24);
  }

  getCached(ad: AdRecord): CreativeInspectionResult | null {
    const mediaHash = this.computeAdMediaHash(ad);
    return this.cache.get(mediaHash) ?? null;
  }

  async inspectCreative(
    ad: AdRecord,
    caseId: string,
    model: string
  ): Promise<{ result: CreativeInspectionResult; cached: boolean; usage: TokenUsageEntry | null }> {
    const mediaHash = this.computeAdMediaHash(ad);
    const existing = this.cache.get(mediaHash);
    if (existing) {
      return { result: existing, cached: true, usage: null };
    }

    const pending = this.inFlight.get(mediaHash);
    if (pending) {
      const result = await pending;
      return { result, cached: true, usage: null };
    }

    let capturedUsage: TokenUsageEntry | null = null;
    const promise = (async (): Promise<CreativeInspectionResult> => {
      const files = ad.media_files;
      const isVideo = files.some((f) => f.toLowerCase().endsWith('.mp4'));
      const mediaType: CreativeInspectionResult['media_type'] =
        files.length === 0 ? 'none' : isVideo ? 'video' : files.length > 1 ? 'carousel' : 'image';

      if (files.length === 0) {
        const res: CreativeInspectionResult = {
          ad_id: ad.ad_id,
          media_hash: mediaHash,
          media_files: [],
          media_type: 'none',
          inspected_with_gemini: false,
          visual_summary: 'No media file attached; text-only ad.',
          key_details: [],
          timestamps_or_frames: [],
          visible_text_or_offers: ad.ad_copy ? [ad.ad_copy] : [],
          language_observed: 'unknown',
          model_used: null,
          error: null,
        };
        this.cache.set(mediaHash, res);
        this.saveCache();
        return res;
      }

      const ai = createGeminiClient();
      const parts: Array<Record<string, unknown>> = [];
      const uploadedFileNames: string[] = [];

      try {
        for (let idx = 0; idx < files.length; idx++) {
          const rel = files[idx];
          const full = path.join(this.datasetDir, rel);
          if (!fs.existsSync(full)) {
            throw new Error(`Media file not found: ${full}`);
          }

          const ext = path.extname(full).toLowerCase();
          if (ext === '.mp4') {
            const uploaded = await withRetry(() =>
              ai.files.upload({
                file: full,
                config: { mimeType: 'video/mp4' },
              })
            );
            if (!uploaded.name || !uploaded.uri) {
              throw new Error(`File upload did not return name/uri for ${rel}`);
            }
            uploadedFileNames.push(uploaded.name);

            let fileState = uploaded.state;
            let fileUri = uploaded.uri;
            let fileMime = uploaded.mimeType ?? 'video/mp4';
            const startWait = Date.now();
            while (fileState === 'PROCESSING') {
              if (Date.now() - startWait > 90000) {
                throw new Error(`Video processing timeout for ${rel}`);
              }
              await new Promise((r) => setTimeout(r, 2000));
              const info = await withRetry(() => ai.files.get({ name: uploaded.name! }), 8, 1500, true);
              fileState = info.state;
              fileUri = info.uri ?? fileUri;
              fileMime = info.mimeType ?? fileMime;
            }
            if (fileState === 'FAILED') {
              throw new Error(`Gemini file processing failed for ${rel}`);
            }
            parts.push({ text: `Video file (${rel}):` });
            parts.push(createPartFromUri(fileUri, fileMime) as unknown as Record<string, unknown>);
          } else {
            const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
            const b64 = fs.readFileSync(full).toString('base64');
            if (files.length > 1) {
              parts.push({ text: `Carousel frame ${idx + 1} (${path.basename(rel)}):` });
            } else {
              parts.push({ text: `Image (${path.basename(rel)}):` });
            }
            parts.push({
              inlineData: {
                mimeType,
                data: b64,
              },
            });
          }
        }

        parts.push({
          text: [
            `Inspect this marketing creative for ad_id=${ad.ad_id} (brand=${ad.brand}, ad_source=${ad.ad_source}).`,
            `Ad copy: ${JSON.stringify(ad.ad_copy)}`,
            `CTA button: ${JSON.stringify(ad.cta)}`,
            'Report ONLY what is genuinely visible or audible in the attached media and copy. Never invent details.',
            'Include exact timestamps (MM:SS-MM:SS) for video scenes/overlays/product demos/CTAs, or carousel frame numbers, or exact visual details (colors, product model, store address text, labels, people, UI screens, offers).',
          ].join('\n'),
        });

        const response = await withRetry(() =>
          ai.models.generateContent({
            model,
            contents: [{ role: 'user', parts: parts as never }],
            config: {
              systemInstruction:
                'You are a precise multimodal creative auditor. Describe only objective, directly observed visual, textual, and audio facts in the creative.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  visual_summary: { type: Type.STRING },
                  key_details: { type: Type.ARRAY, items: { type: Type.STRING } },
                  timestamps_or_frames: { type: Type.ARRAY, items: { type: Type.STRING } },
                  visible_text_or_offers: { type: Type.ARRAY, items: { type: Type.STRING } },
                  language_observed: { type: Type.STRING },
                },
                required: [
                  'visual_summary',
                  'key_details',
                  'timestamps_or_frames',
                  'visible_text_or_offers',
                  'language_observed',
                ],
              },
            },
          })
        );

        const usageMeta = response.usageMetadata;
        if (usageMeta) {
          capturedUsage = {
            case_id: caseId,
            purpose: 'creative_inspection',
            model,
            input_tokens: usageMeta.promptTokenCount ?? 0,
            output_tokens: usageMeta.candidatesTokenCount ?? 0,
            total_tokens: usageMeta.totalTokenCount ?? 0,
            timestamp: new Date().toISOString(),
          };
        }

        const parsed = JSON.parse((response.text ?? '{}').trim()) as {
          visual_summary?: string;
          key_details?: string[];
          timestamps_or_frames?: string[];
          visible_text_or_offers?: string[];
          language_observed?: string;
        };

        const res: CreativeInspectionResult = {
          ad_id: ad.ad_id,
          media_hash: mediaHash,
          media_files: files,
          media_type: mediaType,
          inspected_with_gemini: true,
          visual_summary: parsed.visual_summary ?? '',
          key_details: parsed.key_details ?? [],
          timestamps_or_frames: parsed.timestamps_or_frames ?? [],
          visible_text_or_offers: parsed.visible_text_or_offers ?? [],
          language_observed: parsed.language_observed ?? 'unknown',
          model_used: model,
          error: null,
        };
        this.cache.set(mediaHash, res);
        this.saveCache();
        return res;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          ad_id: ad.ad_id,
          media_hash: mediaHash,
          media_files: files,
          media_type: mediaType,
          inspected_with_gemini: false,
          visual_summary: `Media inspection failed: ${errMsg}`,
          key_details: [],
          timestamps_or_frames: [],
          visible_text_or_offers: [],
          language_observed: 'unknown',
          model_used: model,
          error: errMsg,
        };
      } finally {
        for (const name of uploadedFileNames) {
          ai.files.delete({ name }).catch(() => {});
        }
      }
    })();

    this.inFlight.set(mediaHash, promise);
    try {
      const result = await promise;
      return { result, cached: false, usage: capturedUsage };
    } finally {
      this.inFlight.delete(mediaHash);
    }
  }
}
