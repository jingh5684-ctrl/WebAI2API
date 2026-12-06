/**
 * @fileoverview 豆包聚合适配器（文本 + 图片）
 */

import { manifest as imageManifest } from './doubao.js';
import { manifest as textManifest } from './doubao_text.js';
import { createCombinedAdapter } from '../utils/combined.js';

export const manifest = createCombinedAdapter({
    id: 'doubao_all',
    displayName: '豆包 (文本 + 图片)',
    description: '同一个 Worker 同时使用豆包的文本模型与图片模型：发送消息时根据所选模型自动路由。',
    imageManifest,
    textManifest
});
