/**
 * @fileoverview Google Gemini 聚合适配器（文本 + 图片、视频）
 */

import { manifest as imageManifest } from './gemini.js';
import { manifest as textManifest } from './gemini_text.js';
import { createCombinedAdapter } from '../utils/combined.js';

export const manifest = createCombinedAdapter({
    id: 'gemini_all',
    displayName: 'Google Gemini (文本 + 图片、视频)',
    description: '同一个 Worker 同时使用 Gemini 的文本模型与图片/视频模型：发送消息时根据所选模型自动路由。',
    imageManifest,
    textManifest
});
