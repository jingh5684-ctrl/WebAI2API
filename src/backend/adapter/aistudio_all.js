/**
 * @fileoverview Google AI Studio 聚合适配器（文本 + 图片）
 */

import { manifest as imageManifest } from './aistudio_image.js';
import { manifest as textManifest } from './aistudio.js';
import { createCombinedAdapter } from '../utils/combined.js';

export const manifest = createCombinedAdapter({
    id: 'aistudio_all',
    displayName: 'Google AI Studio (文本 + 图片)',
    description: '同一个 Worker 同时使用 Google AI Studio 的文本模型与 Nano Banana 图片模型：发送消息时根据所选模型自动路由。',
    imageManifest,
    textManifest
});
