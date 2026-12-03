import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { KecareContext } from 'kecare';
import {
    loadProductRegistryFiles,
    productRegistryPath,
    resolveProductPath,
    toPortableProductPath,
    useProductRegistry,
} from './product-registry.ts';

describe('product-registry 跨平台路径与落盘逻辑', () => {
    let tempProjectDir: string;

    beforeEach(async () => {
        tempProjectDir = await mkdtemp(join(tmpdir(), 'kecare-registry-test-'));
    });

    afterEach(async () => {
        await rm(tempProjectDir, { recursive: true, force: true });
    });

    it('应该将项目目录内的绝对路径转为 POSIX 相对路径落盘，并在读取时还原为当前绝对路径', async () => {
        const context: KecareContext = { projectPath: tempProjectDir };
        const generatedPage = join(tempProjectDir, 'app', 'pages', 'guide', 'zh-CN', 'abc12345.vue');
        const generatedMenu = join(tempProjectDir, '.kecare', 'menus', 'docs.menu.generated.ts');

        const registry = useProductRegistry(context);
        registry.register(generatedPage);
        registry.register(generatedMenu);
        await registry.save();

        const rawJson = JSON.parse(await readFile(productRegistryPath(tempProjectDir), 'utf-8')) as { files: string[] };
        expect(rawJson.files).toEqual([
            'app/pages/guide/zh-CN/abc12345.vue',
            '.kecare/menus/docs.menu.generated.ts',
        ]);

        const loaded = await loadProductRegistryFiles(tempProjectDir);
        expect(loaded).toEqual([
            resolve(generatedPage),
            resolve(generatedMenu),
        ]);
    });

    it('应该兼容迁移历史缓存中其他机器遗留的绝对路径', () => {
        const currentThemePath = resolve(tempProjectDir, 'theme');
        const legacyMacPath = '/Users/someone/workspace/kecare/projects/theme/app/pages/blog/zh-CN/aff462d2.vue';

        expect(toPortableProductPath(currentThemePath, legacyMacPath)).toBe('app/pages/blog/zh-CN/aff462d2.vue');
        expect(resolveProductPath(currentThemePath, legacyMacPath)).toBe(
            resolve(currentThemePath, 'app/pages/blog/zh-CN/aff462d2.vue'),
        );
    });

    it('生成中途失败调用 mergeAndSave 时应保留已有登记并合并本轮新写入产物', async () => {
        const firstContext: KecareContext = { projectPath: tempProjectDir };
        const existingFile = join(tempProjectDir, 'app', 'pages', 'index.vue');
        useProductRegistry(firstContext).register(existingFile);
        await useProductRegistry(firstContext).save();

        const abortedContext: KecareContext = { projectPath: tempProjectDir };
        const partialFile = join(tempProjectDir, 'app', 'pages', 'blog', 'zh-CN', 'partial.vue');
        useProductRegistry(abortedContext).register(partialFile);
        await useProductRegistry(abortedContext).mergeAndSave();

        const loaded = await loadProductRegistryFiles(tempProjectDir);
        expect(loaded).toEqual([
            resolve(existingFile),
            resolve(partialFile),
        ]);
    });
});
