import { defineConfig } from "vitest/config";

/**
 * 性能基准专用的 vitest 配置。
 *
 * 基准不在默认的 `npm test` 里跑（每次测试都跑基准太慢），单独一个入口：
 *   npm run bench
 * 等价于 `vitest run --config bench/vitest.config.ts`。
 */
export default defineConfig({
	test: {
		environment: "node",
		include: ["bench/**/*.bench.ts"],
		testTimeout: 300_000,
		hookTimeout: 300_000,
	},
});
