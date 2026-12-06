/**
 * @fileoverview zAI 聚合适配器（文本 + 图片）
 */

import { manifest as imageManifest } from './zai_is.js';
import { manifest as textManifest } from './zai_is_text.js';
import { createCombinedAdapter } from '../utils/combined.js';

export const manifest = createCombinedAdapter({
    id: 'zai_is_all',
    displayName: 'zAI (文本 + 图片)',
    description: '同一个 Worker 同时使用 zAI 的文本模型与图片模型：发送消息时根据所选模型自动路由。',
    imageManifest,
    textManifest
});
