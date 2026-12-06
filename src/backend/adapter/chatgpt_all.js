/**
 * @fileoverview ChatGPT 聚合适配器（文本 + 图片）
 */

import { manifest as imageManifest } from './chatgpt.js';
import { manifest as textManifest } from './chatgpt_text.js';
import { createCombinedAdapter } from '../utils/combined.js';

export const manifest = createCombinedAdapter({
    id: 'chatgpt_all',
    displayName: 'ChatGPT (文本 + 图片)',
    description: '同一个 Worker 同时使用 ChatGPT 的文本模型与图片模型：发送消息时根据所选模型自动路由。',
    imageManifest,
    textManifest
});
