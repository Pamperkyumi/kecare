import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { KecareContext } from 'kecare';

/**
 * 产物登记表：记录本次生成实际写入磁盘的全部产物文件路径。
 *
 * 产物路径由主题模板（*.article.ts / *.list.ts / *.archives.ts）返回的 fsPath 决定，
 * 生成器无法预知，因此 clean 命令不能靠硬编码目录来清理，只能依赖这里的登记。
 *
 * 可移植性约定：落盘到 product-registry.json 时统一转为相对于 projectPath 的 POSIX 相对路径，
 * 避免跨机器、跨操作系统（macOS / Linux / Windows）克隆或构建时绝对路径失效。
 *
 * 生命周期：每次 gen/dev 周期都会创建新的 context，登记表随之在内存中重建；
 * 各模块写盘时调用 register() 登记，emitModuleFinish 结束时统一落盘；
 * 若生成中途抛错中断，调用 mergeAndSave() 将已写盘产物合并落盘，避免遗留孤儿文件；
 * clean 命令读取登记表并还原为当前机器绝对路径后逐文件清理。
 */

type ProductRegistryModule = {
    // 登记一个生成产物文件路径
    register: (fsPath: string) => void;
    // 将本轮登记表覆盖落盘到 .kecare/cache/product-registry.json
    save: () => Promise<void>;
    // 生成中途异常中断时：将本轮已产生的产物与磁盘已有登记合并落盘，避免孤儿残留
    mergeAndSave: () => Promise<void>;
};

// 将产物路径转为相对于 projectPath 的 POSIX 相对路径（跨平台可移植）
export function toPortableProductPath(projectPath: string, fsPath: string): string {
    const normalizedInput = fsPath.replace(/\\/g, '/');
    if (!normalizedInput.startsWith('/') && !/^[a-zA-Z]:\//.test(normalizedInput)) {
        return normalizedInput.replace(/^\.\//, '');
    }

    const resolvedProject = resolve(projectPath);
    const resolvedFile = resolve(fsPath);
    const rel = relative(resolvedProject, resolvedFile).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        return rel;
    }

    // 兼容历史缓存中其他机器遗留的绝对路径（如 /Users/.../projects/theme/app/pages/...）
    const marker = `/${basename(resolvedProject)}/`;
    const markerIdx = normalizedInput.lastIndexOf(marker);
    if (markerIdx !== -1) {
        return normalizedInput.slice(markerIdx + marker.length);
    }

    return normalizedInput;
}

// 将登记表或缓存中的路径还原为当前机器上的绝对路径（兼容相对路径与旧版绝对路径）
export function resolveProductPath(projectPath: string, storedPath: string): string {
    const normalized = storedPath.replace(/\\/g, '/');
    if (!normalized.startsWith('/') && !/^[a-zA-Z]:\//.test(normalized)) {
        return resolve(projectPath, normalized);
    }
    if (existsSync(storedPath)) {
        return resolve(storedPath);
    }

    const resolvedProject = resolve(projectPath);
    const marker = `/${basename(resolvedProject)}/`;
    const markerIdx = normalized.lastIndexOf(marker);
    if (markerIdx !== -1) {
        return resolve(resolvedProject, normalized.slice(markerIdx + marker.length));
    }

    return resolve(storedPath);
}

function createProductRegistry(context: KecareContext): ProductRegistryModule {
    const files: string[] = [];

    return {
        register(fsPath: string) {
            files.push(toPortableProductPath(context.projectPath, fsPath));
        },
        async save() {
            // 去重后落盘，避免同一文件被重复登记
            const uniqueFiles = [...new Set(files)];
            if (uniqueFiles.length === 0) return;
            await mkdir(join(context.projectPath, '.kecare', 'cache'), { recursive: true });
            await writeFile(productRegistryPath(context.projectPath), JSON.stringify({ files: uniqueFiles }, null, 2), 'utf-8');
        },
        async mergeAndSave() {
            if (files.length === 0) return;
            const existingResolved = await loadProductRegistryFiles(context.projectPath);
            const mergedPortable: string[] = [];
            for (const existingPath of existingResolved) {
                mergedPortable.push(toPortableProductPath(context.projectPath, existingPath));
            }
            for (const currentPath of files) {
                mergedPortable.push(currentPath);
            }
            const uniqueFiles = [...new Set(mergedPortable)];
            if (uniqueFiles.length === 0) return;
            await mkdir(join(context.projectPath, '.kecare', 'cache'), { recursive: true });
            await writeFile(productRegistryPath(context.projectPath), JSON.stringify({ files: uniqueFiles }, null, 2), 'utf-8');
        },
    };
}

// 以 context 为键缓存登记表实例：每次 gen 都会创建新的 context，
// 登记表随 context 重建，避免 dev 多周期间残留上一轮的产物记录
const instances = new WeakMap<KecareContext, ProductRegistryModule>();

export function useProductRegistry(context: KecareContext): ProductRegistryModule {
    let instance = instances.get(context);
    if (!instance) {
        instance = createProductRegistry(context);
        instances.set(context, instance);
    }
    return instance;
}

// 登记表文件路径
export function productRegistryPath(projectPath: string): string {
    return join(projectPath, '.kecare', 'cache', 'product-registry.json');
}

// 读取登记的全部产物路径并解析为当前环境绝对路径（clean 命令使用）；文件不存在或损坏时返回空数组
export async function loadProductRegistryFiles(projectPath: string): Promise<string[]> {
    try {
        const raw = await readFile(productRegistryPath(projectPath), 'utf-8');
        const registry = JSON.parse(raw) as { files?: unknown };
        if (!Array.isArray(registry.files)) return [];
        const rawFiles = registry.files.filter((file): file is string => typeof file === 'string' && file.length > 0);
        const resolvedFiles: string[] = [];
        for (const file of rawFiles) {
            resolvedFiles.push(resolveProductPath(projectPath, file));
        }
        return resolvedFiles;
    } catch {
        return [];
    }
}
