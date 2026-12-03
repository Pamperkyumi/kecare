import { Glob, YAML } from "bun";
import type { ArticleVariant, FrontMatter, KecareContext } from "kecare";
import { marked } from 'marked';
import { tabsExtension, resetTabsTokenUid } from './markedrenderer/tabs-marked.ts';
import markedKatex from 'marked-katex-extension';
import type { InputDriverChunk } from "../__ROOT__.ts";
import { basename, join } from 'path';
import { parseFrontMatter } from "../../utils/parse-front-matter.ts";
import { extraDescFromHtml } from "../../utils/extra-desc-from-html.ts";
import { useKecareConfig } from "../../utils/kecare-config.ts";
import { translator } from "./translator/translator.ts";
import GithubSlugger from 'github-slugger';
import { parseDateString } from "kecare";
import { useThemeConfig } from "../../utils/theme-config.ts";
import { resolveProductPath, toPortableProductPath } from "../../utils/product-registry.ts";
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';

export type MarkdownOriginalArticle = ArticleVariant & {
    fsPath: string;
}

type MarkdownCacheEntry = {
    contentHash: string;
    variants: ArticleVariant[];
}

export type MarkdownCacheManifest = {
    // v2：产物路径字段 __REAL_FS_PATHS__ / __REAL_RELATIVE_PATHS__ 从单个字符串升级为路径数组
    version: 2;
    articles: Record<string, MarkdownCacheEntry>;
}

// marked 的扩展注册是累积的，dev 模式下多次调用 markdownInputDriver 会重复追加扩展。
// 用此标志保证整个进程只注册一次，避免内存增长与重复 tokenizer 分支。
let markedInitialized = false;

export async function loadMarkdownCache(cachePath: string, projectPath?: string): Promise<MarkdownCacheManifest> {
    // 读取并解析缓存文件，不存在或损坏时视作空缓存
    let rawManifest: unknown;
    try {
        const raw = await readFile(cachePath, 'utf-8');
        rawManifest = JSON.parse(raw);
    } catch {
        return { version: 2, articles: {} };
    }
    if (typeof rawManifest !== 'object' || rawManifest === null) return { version: 2, articles: {} };
    const manifest = rawManifest as { version?: number; articles?: Record<string, MarkdownCacheEntry> };
    if (typeof manifest.articles !== 'object' || manifest.articles === null) return { version: 2, articles: {} };

    // v1 → v2 迁移：产物路径从单个字符串升级为路径数组（多个模板会产出多个产物文件）
    if (manifest.version === 1) {
        for (const key of Object.keys(manifest.articles)) {
            const entry = manifest.articles[key];
            if (!entry || !Array.isArray(entry.variants)) continue;
            for (const variant of entry.variants) {
                variant.__REAL_FS_PATHS__ = normalizeProductPaths(variant.__REAL_FS_PATHS__);
                variant.__REAL_RELATIVE_PATHS__ = normalizeProductPaths(variant.__REAL_RELATIVE_PATHS__);
            }
        }
        manifest.version = 2;
    }

    if (manifest.version !== 2) return { version: 2, articles: {} };

    // 若提供了 projectPath，将缓存中的相对路径（或跨机器旧版绝对路径）还原为当前机器绝对路径
    if (projectPath) {
        for (const key of Object.keys(manifest.articles)) {
            const entry = manifest.articles[key];
            if (!entry || !Array.isArray(entry.variants)) continue;
            for (const variant of entry.variants) {
                if (!Array.isArray(variant.__REAL_FS_PATHS__)) continue;
                const resolvedPaths: string[] = [];
                for (const storedPath of variant.__REAL_FS_PATHS__) {
                    if (typeof storedPath === 'string' && storedPath.length > 0) {
                        resolvedPaths.push(resolveProductPath(projectPath, storedPath));
                    }
                }
                variant.__REAL_FS_PATHS__ = resolvedPaths;
            }
        }
    }

    return manifest as MarkdownCacheManifest;
}

// 将历史版本中字符串形式的产物路径统一为路径数组
function normalizeProductPaths(value: unknown): string[] {
    if (typeof value === 'string' && value.length > 0) return [value];
    if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.length > 0);
    return [];
}

// 序列化 manifest 时将 __REAL_FS_PATHS__ 转为相对于 projectPath 的可移植路径，不修改内存中的绝对路径
function serializePortableManifest(manifest: MarkdownCacheManifest, projectPath: string): MarkdownCacheManifest {
    const portableArticles: Record<string, MarkdownCacheEntry> = {};
    for (const key of Object.keys(manifest.articles)) {
        const entry = manifest.articles[key];
        if (!entry) continue;
        const portableVariants: ArticleVariant[] = [];
        for (const variant of entry.variants) {
            if (!Array.isArray(variant.__REAL_FS_PATHS__)) {
                portableVariants.push(variant);
                continue;
            }
            const portablePaths: string[] = [];
            for (const fsPath of variant.__REAL_FS_PATHS__) {
                portablePaths.push(toPortableProductPath(projectPath, fsPath));
            }
            portableVariants.push({
                ...variant,
                __REAL_FS_PATHS__: portablePaths,
            });
        }
        portableArticles[key] = {
            contentHash: entry.contentHash,
            variants: portableVariants,
        };
    }
    return {
        version: manifest.version,
        articles: portableArticles,
    };
}

export async function markdownInputDriver(context: KecareContext, chunks: Array<InputDriverChunk>): Promise<void> {
    // tabs 的 uid 每次调用都重置，避免跨周期 uid 单调增长导致页面 id 冲突
    resetTabsTokenUid();
    // marked 扩展只在进程内注册一次，避免 dev 多周期累积
    if (!markedInitialized) {
        marked.use({ extensions: [tabsExtension] }, markedKatex({
            throwOnError: false,
            output: 'html',
        }));
        markedInitialized = true;
    }

    const headingRenderer = new marked.Renderer();
    headingRenderer.heading = function (token: any) {
        const depth = token.depth;
        const rawText = this.parser.parseInline(token.tokens ?? []);
        const text = rawText.replace(/<[^>]+>/g, '').trim();
        const slugger = new GithubSlugger();
        const headingId = slugger.slug(text);
        return `<h${depth} id="${headingId}">${rawText}</h${depth}>\n`;
    };

    const articlePath = join(context.projectPath, '.kecare', 'articles');
    const glob = new Glob('**/*.{md,mdx,markdown}');
    const cachePath = join(context.projectPath, '.kecare', 'cache', 'markdown-manifest.json');
    const manifest = await loadMarkdownCache(cachePath, context.projectPath);
    let cacheSaveQueue = Promise.resolve();
    const saveManifest = async () => {
        cacheSaveQueue = cacheSaveQueue.then(async () => {
            await mkdir(join(context.projectPath, '.kecare', 'cache'), { recursive: true });
            const portableManifest = serializePortableManifest(manifest, context.projectPath);
            await writeFile(cachePath, JSON.stringify(portableManifest, null, 2), 'utf-8');
        });
        await cacheSaveQueue;
    };

    // 处理每篇文章和它的翻译（使用 cwd 扫描并统一转为 POSIX 相对路径，保证跨系统 URL hash 与缓存键一致）
    for await (const rel of glob.scan({ cwd: articlePath, onlyFiles: true })) chunks.push(async (emitArticleHandle) => {
        const fsPath = join(articlePath, rel);
        const normalizedRel = rel.replace(/\\/g, '/');
        const relativePath = normalizedRel.startsWith('/') ? normalizedRel : `/${normalizedRel}`;
        const file = Bun.file(fsPath);
        const rawContent = await file.text();
        // 统一换行符为 LF 后计算内容哈希，避免 Windows git autocrlf 导致缓存全部失效
        const normalizedContent = rawContent.replace(/\r\n/g, '\n');
        const contentHash = Bun.hash.xxHash3(normalizedContent, 5678n).toString(16);
        const cached = manifest.articles[relativePath];
        if (
            cached?.contentHash === contentHash
            && Array.isArray(cached.variants)
            && cached.variants.length > 0
        ) {
            // 缓存命中：译文等数据都在 manifest 中，无需重新翻译。
            // 但如果产物 .vue 文件在磁盘上缺失（如 CI 全新 checkout 的场景），
            // 则不能跳过页面生成，需要用缓存数据重新生成产物文件。
            // 一个变体可能由多个模板产出多个文件，任一文件缺失都需要重新生成
            let needRegenerate = false;
            for (const cachedArticle of cached.variants) {
                const realFsPaths = cachedArticle.__REAL_FS_PATHS__;
                if (!Array.isArray(realFsPaths) || realFsPaths.length === 0 || realFsPaths.some((p) => !existsSync(p))) {
                    needRegenerate = true;
                    break;
                }
            }
            for (const cachedArticle of cached.variants) {
                const variantCopy: ArticleVariant = {
                    ...cachedArticle,
                    __SKIP_ARTICLE_GENERATOR__: !needRegenerate,
                };
                await emitArticleHandle(context, variantCopy);
                if (needRegenerate && Array.isArray(variantCopy.__REAL_FS_PATHS__)) {
                    cachedArticle.__REAL_FS_PATHS__ = variantCopy.__REAL_FS_PATHS__;
                    cachedArticle.__REAL_RELATIVE_PATHS__ = variantCopy.__REAL_RELATIVE_PATHS__;
                }
            }
            if (needRegenerate) {
                await saveManifest();
            }
            return;
        }

        const frontMatterStr = parseFrontMatter(rawContent);
        let rawFrontMatter = YAML.parse(frontMatterStr) as FrontMatter;
        if (!rawFrontMatter) throw new Error(`[markdown] ${fsPath} 中的 frontmatter 不能为空,请检查文档格式`);

        let rawMarkdown = frontMatterStr ? rawContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '') : rawContent;


        const cover = rawFrontMatter.cover
        // console.log(`[markdown] ${fsPath} 中的 cover 字段值为 ${cover}`);
        let finalCover = cover;
        if (!finalCover) {
            const themeConfig = await useThemeConfig(context);
            const images = themeConfig.imageUrl;
            if (images && images.length > 0) {
                const randomIndex = Math.floor(Math.random() * images.length);
                finalCover = images[randomIndex];
                // console.log(`[markdown] ${fsPath} 中的 cover 字段为空,已随机选择 ${finalCover}`);
            }
        }

        let desc
        if (rawFrontMatter.desc && rawFrontMatter.desc.trim().length > 0) {
            desc = rawFrontMatter.desc.trim()
        } else {
            desc = extraDescFromHtml(rawMarkdown, 120)
        }

        // 元数据
        const frontMatter: FrontMatter = {
            cover: finalCover,
            layout: rawFrontMatter.layout ?? undefined,
            title: (rawFrontMatter.title ?? basename(fsPath, '.md')).trim(),
            menu: rawFrontMatter.menu ?? undefined,
            tags: rawFrontMatter.tags ?? [],
            desc: desc,
            translate: rawFrontMatter.translate ?? ['en-US'], // 翻译数组中的第一个元素，默认为文档自身的语言
            sticky: rawFrontMatter.sticky ?? 0,
            author: rawFrontMatter.author ?? undefined,
            date: rawFrontMatter.date ?? undefined,
            hidden: rawFrontMatter.hidden ?? false,
            type: rawFrontMatter.type ?? undefined,
        }

        // 校验数据是否正确
        if (!frontMatter.title || frontMatter.title === '') throw new Error(`[markdown] ${fsPath} 中的 title 字段不能为空`);
        if (frontMatter.menu !== undefined && typeof frontMatter.menu !== 'string') throw new Error(`[markdown] ${fsPath} 中的 menu 字段必须是字符串数组`);
        if (!Array.isArray(frontMatter.tags)) throw new Error(`[markdown] ${fsPath} 中的 tags 字段必须是数组`);
        if (!Array.isArray(frontMatter.translate)) throw new Error(`[markdown] ${fsPath} 中的 translate 字段必须是数组`);
        if (frontMatter.translate.length < 1) throw new Error(`[markdown] ${fsPath} 中的 translate 字段必须包含至少一个语言`);
        for (const lang of frontMatter.translate) {
            if (typeof lang !== 'string' || !/^[a-z]{2,3}(-[A-Z]{0,3})?$/.test(lang)) throw new Error(`[markdown] ${fsPath} 中的 translate 字段包含无效的语言代码 "${lang}"，期望格式如 "en-US" 或 "zh-CN"`);
        }
        if (frontMatter.author !== undefined && typeof frontMatter.author !== 'string') throw new Error(`[markdown] ${fsPath} 中的 author 字段必须是字符串`);
        if (typeof frontMatter.sticky !== 'number') throw new Error(`[markdown] ${fsPath} 中的 sticky 字段必须是数字`);
        if (!parseDateString(frontMatter.date)) throw new Error(`[markdown] ${fsPath} 中的 date 字段格式错误，期望格式如 "2026-03-01"`);
        if (typeof frontMatter.hidden !== 'boolean') throw new Error(`[markdown] ${fsPath} 中的 hidden 字段必须是布尔值`);
        if (typeof frontMatter.type !== "undefined" && typeof frontMatter.type !== 'string') throw new Error(`[markdown] ${fsPath} 中的 type 字段必须是字符串`);
        if (frontMatter.hidden === true) {
            // 切换为隐藏时，清理已生成的 .vue 文件，避免产生孤儿产物。
            // 一个变体可能由多个模板产出多个文件，必须全部清理
            if (cached?.variants) {
                for (const variant of cached.variants) {
                    const realFsPaths = variant.__REAL_FS_PATHS__;
                    if (!Array.isArray(realFsPaths)) continue;
                    for (const realFsPath of realFsPaths) {
                        if (existsSync(realFsPath)) await rm(realFsPath, { force: true });
                    }
                }
            }
            delete manifest.articles[relativePath];
            await saveManifest();
            return;
        }

        const variants: ArticleVariant[] = [];
        // 开始处理翻译
        for (const language of frontMatter.translate) {
            // 对于原始语言，直接使用原始内容，无需翻译
            if (language === frontMatter.translate[0]) {
                const html = `<div class="kecare">${await marked.parse(rawMarkdown, { renderer: headingRenderer })}</div>`;
                const desc = frontMatter.desc
                const hash = await Bun.hash.xxHash3(relativePath, 1234n).toString(16).slice(0, 8);
                const article: ArticleVariant = {
                    lang: language,
                    title: frontMatter.title,
                    html: html,
                    isOriginalLang: true,
                    menu: frontMatter.menu,
                    desc: desc,
                    hash: hash,
                    relativePath,
                    frontMatter,
                    cover: finalCover,
                    rawMarkdown: rawMarkdown,
                };
                await emitArticleHandle(context, article);
                variants.push(article);
                continue;
            }
            const config = await useKecareConfig(context);
            if (!config?.llm) throw new Error('[markdown] 大语言模型配置不能为空，不能自动进行 AI 翻译');
            const translatedMarkdown = await translator({
                llm: config.llm,
                text: rawMarkdown,
                title: frontMatter.title,
                lang: language,
                kecareContext: context,
            });
            const html = `<div class="kecare">${await marked.parse(translatedMarkdown[1], { renderer: headingRenderer })}</div>`;
            // 译文页面的简介从译文正文中提取，保证摘要语言与页面语言一致
            // （frontMatter.desc 是原始语言的简介，只用于原始语言变体）
            const desc = extraDescFromHtml(translatedMarkdown[1], 120);
            const hash = await Bun.hash.xxHash3(relativePath, 1234n).toString(16).slice(0, 8);
            const article: ArticleVariant = {
                lang: language,
                title: translatedMarkdown[0],
                html: html,
                menu: frontMatter.menu,
                isOriginalLang: false,
                desc: desc,
                hash: hash,
                relativePath,
                frontMatter,
                cover: finalCover,
                rawMarkdown: rawMarkdown,
                translatedMarkdown: translatedMarkdown[1],
            };
            await emitArticleHandle(context, article);
            variants.push(article);
            continue
        }

        manifest.articles[relativePath] = {
            contentHash,
            variants,
        };
        await saveManifest();
    });
}
