import { $ } from "bun";

// 固定以当前脚本所在目录为工作目录，支持从仓库根目录（bun run test）或 projects/test 目录直接调用
await $`bun run ../generator/index.ts gen ./test-menu-normal`.cwd(import.meta.dir);

