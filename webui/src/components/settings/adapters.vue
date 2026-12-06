<script setup>
import { ref, onMounted, reactive, computed } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import { message } from 'ant-design-vue';
import { SettingOutlined, AppstoreOutlined } from '@ant-design/icons-vue';

const settingsStore = useSettingsStore();

const drawerVisible = ref(false);
const currentAdapter = ref(null);
const currentConfig = reactive({});

// 模型过滤配置
const modelFilter = reactive({
    mode: 'blacklist',
    list: []
});

// 挂载时获取数据
onMounted(async () => {
    await Promise.all([
        settingsStore.fetchAdaptersMeta(),
        settingsStore.fetchAdapterConfig()
    ]);
});

// 适配器是否启用（默认启用）
const isEnabled = (adapter) => {
    return settingsStore.adapterConfig?.[adapter.id]?.enabled !== false;
};

// 去掉适配器 ID 的形态后缀，得到供应商分组键
const stripSuffix = (id) => id.replace(/_(all|text)$/, '');

// 去掉显示名里的括号说明，得到供应商名称
const stripParen = (name) => (name || '').replace(/[（(].*?[)）]/g, '').trim();

// 展开的分组
const activeGroups = ref([]);

// 排序：启用优先，其次按 ID
const sortAdapters = (adapters) => [...adapters].sort((a, b) => {
    return Number(isEnabled(b)) - Number(isEnabled(a)) || a.id.localeCompare(b.id);
});

// 按供应商分组（默认折叠），聚合型适配器（*_all）单独成组
const groups = computed(() => {
    const map = new Map();
    const aggregates = [];
    for (const adapter of settingsStore.adaptersMeta) {
        if (/_all$/.test(adapter.id)) {
            aggregates.push(adapter);
            continue;
        }
        const key = stripSuffix(adapter.id);
        if (!map.has(key)) map.set(key, { key, adapters: [] });
        map.get(key).adapters.push(adapter);
    }

    const result = Array.from(map.values()).map(group => {
        const base = group.adapters.find(a => a.id === group.key) || group.adapters[0];
        const adapters = sortAdapters(group.adapters);
        return {
            ...group,
            label: stripParen(base.displayName) || group.key,
            adapters,
            enabledCount: adapters.filter(isEnabled).length
        };
    }).sort((a, b) => b.enabledCount - a.enabledCount || a.label.localeCompare(b.label));

    if (aggregates.length > 0) {
        const adapters = sortAdapters(aggregates);
        result.unshift({
            key: '__aggregate__',
            label: '聚合模式（文本 + 图片）',
            adapters,
            enabledCount: adapters.filter(isEnabled).length
        });
    }

    return result;
});

// 切换启用状态
const toggleEnabled = async (adapter, enabled) => {
    const existing = settingsStore.adapterConfig?.[adapter.id] || {};
    await settingsStore.saveAdapterConfig({
        [adapter.id]: { ...existing, enabled }
    });
};

// 模型能力标签
const capabilityMeta = {
    text: { label: '文本', color: 'blue' },
    image: { label: '图片', color: 'magenta' },
    code: { label: '代码', color: 'purple' },
    search: { label: '搜索', color: 'green' },
    vision: { label: '视觉', color: 'orange' },
    file: { label: '文件', color: 'cyan' }
};

// 模型面板标题（模型数量 + 同步状态）
const modelPanelHeader = (adapter) => {
    const count = adapter.modelCount ?? adapter.models?.length ?? 0;
    const source = adapter.modelsSource === 'dynamic' ? '已同步' : '静态清单';
    const time = adapter.modelsUpdatedAt ? ` · ${new Date(adapter.modelsUpdatedAt).toLocaleString()}` : '';
    return `模型管理（${count} 个 · ${source}${time}）`;
};

// 检查模型是否启用
const isModelEnabled = (modelId) => {
    const inList = modelFilter.list.includes(modelId);
    if (modelFilter.mode === 'whitelist') {
        return inList;
    } else {
        return !inList;
    }
};

// 切换模型启用/禁用
const toggleModel = (modelId, enabled) => {
    const idx = modelFilter.list.indexOf(modelId);

    if (modelFilter.mode === 'whitelist') {
        // 白名单模式：启用=加入列表，禁用=移出列表
        if (enabled && idx === -1) {
            modelFilter.list.push(modelId);
        } else if (!enabled && idx !== -1) {
            modelFilter.list.splice(idx, 1);
        }
    } else {
        // 黑名单模式：禁用=加入列表，启用=移出列表
        if (!enabled && idx === -1) {
            modelFilter.list.push(modelId);
        } else if (enabled && idx !== -1) {
            modelFilter.list.splice(idx, 1);
        }
    }
};

// 切换模式时重置列表
const onModeChange = (newMode) => {
    if (newMode !== modelFilter.mode) {
        modelFilter.mode = newMode;
        modelFilter.list = [];
    }
};

// 打开抽屉进行编辑
const handleEdit = (adapter) => {
    currentAdapter.value = adapter;
    // 加载现有配置或默认值
    const existing = settingsStore.adapterConfig[adapter.id] || {};

    // 重置当前配置表单
    Object.keys(currentConfig).forEach(key => delete currentConfig[key]);

    // 使用现有值或schema中的默认值初始化表单
    if (adapter.configSchema) {
        adapter.configSchema.forEach(field => {
            if (existing[field.key] !== undefined) {
                currentConfig[field.key] = existing[field.key];
            } else {
                currentConfig[field.key] = field.default;
            }
        });
    }

    // 初始化模型过滤配置
    const filter = adapter.modelFilter || { mode: 'blacklist', list: [] };
    modelFilter.mode = filter.mode || 'blacklist';
    modelFilter.list = [...(filter.list || [])];

    drawerVisible.value = true;
};

// 保存配置
const handleSave = async () => {
    if (!currentAdapter.value) return;

    const existing = settingsStore.adapterConfig?.[currentAdapter.value.id] || {};
    const configToSave = {
        [currentAdapter.value.id]: {
            ...existing,
            ...currentConfig,
            modelFilter: {
                mode: modelFilter.mode,
                list: [...modelFilter.list]
            }
        }
    };

    const success = await settingsStore.saveAdapterConfig(configToSave);
    if (success) {
        // 更新本地缓存
        const adapter = settingsStore.adaptersMeta.find(a => a.id === currentAdapter.value.id);
        if (adapter) {
            adapter.modelFilter = { mode: modelFilter.mode, list: [...modelFilter.list] };
        }
        drawerVisible.value = false;
    }
};
</script>

<template>
    <a-layout style="background: transparent;">
        <a-card title="适配器管理" :bordered="false">
            <template #extra>
                <a-button type="link" @click="settingsStore.fetchAdaptersMeta">刷新列表</a-button>
            </template>

            <a-collapse v-model:activeKey="activeGroups">
                <a-collapse-panel v-for="group in groups" :key="group.key">
                    <template #header>
                        <div style="display: flex; align-items: center; gap: 8px;">
                            <AppstoreOutlined style="color: #1890ff;" />
                            <span style="font-weight: 600;">{{ group.label }}</span>
                            <a-tag style="margin: 0;">{{ group.adapters.length }} 种</a-tag>
                            <a-tag :color="group.enabledCount > 0 ? 'green' : 'default'" style="margin: 0;">
                                已启用 {{ group.enabledCount }}
                            </a-tag>
                        </div>
                    </template>

                    <div v-if="group.key === '__aggregate__'"
                        style="font-size: 12px; color: #8c8c8c; line-height: 1.7; margin-bottom: 8px;">
                        聚合适配器 = 用一个 Worker 同时提供该供应商的文本和图片模型（按模型自动分发）。
                        仅图片类供应商（NanoBananaFree、Google Flow、Sora 等）没有可聚合的文本适配器，直接启用它们的单适配器即可。
                        未启用的聚合项在工作池下拉里会标注「未启用」，选中后会自动启用。
                    </div>

                    <a-list :data-source="group.adapters" size="small">
                        <template #renderItem="{ item }">
                            <a-list-item>
                                <div style="display: flex; align-items: center; justify-content: space-between; width: 100%; gap: 12px;">
                                    <div style="min-width: 0; cursor: pointer; opacity: 1;"
                                        :style="{ opacity: isEnabled(item) ? 1 : 0.55 }" @click="handleEdit(item)">
                                        <div style="font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                                            {{ item.displayName || item.id }}
                                        </div>
                                        <div style="font-size: 12px; color: #8c8c8c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                                            {{ item.id }}
                                        </div>
                                    </div>
                                    <div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">
                                        <a-tooltip :title="isEnabled(item) ? '已启用，可在工作池中选择' : '未启用，工作池中不可选择'">
                                            <span @click.stop>
                                                <a-switch size="small" :checked="isEnabled(item)"
                                                    @change="checked => toggleEnabled(item, checked)" />
                                            </span>
                                        </a-tooltip>
                                        <a @click="handleEdit(item)">
                                            <SettingOutlined style="font-size: 16px; color: #8c8c8c;" />
                                        </a>
                                    </div>
                                </div>
                            </a-list-item>
                        </template>
                    </a-list>
                </a-collapse-panel>
            </a-collapse>
        </a-card>

        <!-- 配置抽屉 -->
        <a-drawer v-if="currentAdapter" v-model:open="drawerVisible" :title="`配置适配器 - ${currentAdapter.id}`" width="500"
            placement="right">
            <!-- 适配器描述 -->
            <div v-if="currentAdapter.description"
                style="margin-bottom: 16px; padding: 12px; background: #f5f5f5; border-radius: 6px; color: #666; font-size: 13px; line-height: 1.6;">
                {{ currentAdapter.description }}
            </div>

            <!-- 模型管理折叠面板 -->
            <a-collapse v-if="currentAdapter.models && currentAdapter.models.length > 0" style="margin-bottom: 16px;">
                <a-collapse-panel key="models" :header="modelPanelHeader(currentAdapter)">
                    <!-- 模式选择 -->
                    <div style="margin-bottom: 12px;">
                        <span style="margin-right: 12px; color: #666;">过滤模式:</span>
                        <a-radio-group :value="modelFilter.mode" @change="e => onModeChange(e.target.value)">
                            <a-radio value="blacklist">黑名单</a-radio>
                            <a-radio value="whitelist">白名单</a-radio>
                        </a-radio-group>
                    </div>
                    <div style="font-size: 12px; color: #999; margin-bottom: 12px;">
                        {{ modelFilter.mode === 'blacklist' ? '关闭的模型将被禁用，其他模型可用' : '仅开启的模型可用，其他模型禁用' }}
                    </div>

                    <!-- 模型列表 -->
                    <div style="max-height: 300px; overflow-y: auto;">
                        <div v-for="model in currentAdapter.models" :key="model.id"
                            style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 0; border-bottom: 1px solid #f0f0f0;">
                            <div style="min-width: 0; flex: 1;">
                                <div :title="model.id"
                                    style="font-size: 13px; color: #333; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                                    {{ model.displayName || model.id }}
                                </div>
                                <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-top: 4px;">
                                    <a-tag v-for="cap in (model.capabilities || [])" :key="cap"
                                        :color="capabilityMeta[cap]?.color || 'default'"
                                        style="margin: 0; font-size: 11px; line-height: 16px;">
                                        {{ capabilityMeta[cap]?.label || cap }}
                                    </a-tag>
                                    <a-tag v-if="model.source === 'dynamic'" color="gold"
                                        style="margin: 0; font-size: 11px; line-height: 16px;">同步</a-tag>
                                </div>
                            </div>
                            <a-switch :checked="isModelEnabled(model.id)"
                                @change="checked => toggleModel(model.id, checked)" size="small" />
                        </div>
                    </div>
                </a-collapse-panel>
            </a-collapse>

            <!-- 其他配置项 -->
            <div v-if="!currentAdapter.configSchema || currentAdapter.configSchema.length === 0">
                <a-empty v-if="!currentAdapter.models || currentAdapter.models.length === 0" description="该适配器没有可配置项" />
            </div>

            <a-form layout="vertical" v-if="currentAdapter.configSchema && currentAdapter.configSchema.length > 0">
                <template v-for="field in currentAdapter.configSchema" :key="field.key">
                    <a-form-item :label="field.label" :required="field.required">
                        <!-- 字符串输入 -->
                        <a-input v-if="field.type === 'string'" v-model:value="currentConfig[field.key]"
                            :placeholder="field.placeholder" />

                        <!-- 数字输入 -->
                        <a-input-number v-if="field.type === 'number'" v-model:value="currentConfig[field.key]"
                            :min="field.min" :max="field.max" style="width: 100%;" />

                        <!-- 布尔开关 -->
                        <div v-if="field.type === 'boolean'">
                            <a-switch v-model:checked="currentConfig[field.key]" />
                        </div>

                        <!-- 下拉选择 -->
                        <a-select v-if="field.type === 'select'" v-model:value="currentConfig[field.key]"
                            :options="field.options" />

                        <div v-if="field.note" style="font-size: 12px; color: #8c8c8c; margin-top: 4px;">
                            {{ field.note }}
                        </div>
                    </a-form-item>
                </template>
            </a-form>

            <template #footer>
                <div style="text-align: right;">
                    <a-button style="margin-right: 8px" @click="drawerVisible = false">取消</a-button>
                    <a-button type="primary" @click="handleSave">保存配置</a-button>
                </div>
            </template>
        </a-drawer>
    </a-layout>
</template>
