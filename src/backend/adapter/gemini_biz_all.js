/**
 * @fileoverview Gemini Business 聚合适配器（文本 + 图片、视频）
 */

import { manifest as imageManifest } from './gemini_biz.js';
import { manifest as textManifest } from './gemini_biz_text.js';
import { createCombinedAdapter } from '../utils/combined.js';

export const manifest = createCombinedAdapter({
    id: 'gemini_biz_all',
    displayName: 'Gemini Business (文本 + 图片、视频)',
    description: '同一个 Worker 同时使用 Gemini Business 的文本模型与图片/视频模型：发送消息时根据所选模型自动路由。',
    imageManifest,
    textManifest
});
