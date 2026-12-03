import { join } from "path";
import { pathToFileURL } from "node:url";
import type { KecareConfig, KecareContext } from "kecare";
import { existsSync } from "fs";

// 校验 KecareConfig 的 llm 字段，字段缺失时抛出错误（在 gen 阶段早失败，而不是翻译时才报错）。
// 独立导出为纯函数，供 createKecareConfig 与单元测试共用同一份校验逻辑，避免测试复制源码
export function validateKecareConfig(config: KecareConfig): void {
    // 没有 llm 配置视为合法（不启用 AI 翻译）
    if (!config.llm) return;
    if (!config.llm.model) throw new Error('llm.model 不能为空');
    if (!config.llm.apiKey) throw new Error('llm.apiKey 不能为空，请通过 KECARE_LLM_API_KEY 或 API_KEY 环境变量配置');
    if (!config.llm.apiBaseUrl) throw new Error('llm.apiBaseUrl 不能为空');
}

async function createKecareConfig(context: KecareContext) {
    const configPath = join(context.projectPath, '.kecare', 'kecare.config.ts');
    if (!existsSync(configPath)) return {} as KecareConfig;
    const configModule = await import(pathToFileURL(configPath).href);
    const config = (await configModule.kecareConfig(context)) as KecareConfig;

    // llm 实际来自 kecareConfig() 的返回值，需在结果上校验
    validateKecareConfig(config);

    return config;
}

// 以 context 为键缓存配置：每次 gen 都会创建新的 context，
// 因此同进程多次调用（测试、watch 模式）不会复用上一轮的配置
const instances = new WeakMap<KecareContext, ReturnType<typeof createKecareConfig>>();

export function useKecareConfig(context: KecareContext): ReturnType<typeof createKecareConfig> {
    let instance = instances.get(context);
    if (!instance) {
        instance = createKecareConfig(context);
        instances.set(context, instance);
    }
    return instance;
}
