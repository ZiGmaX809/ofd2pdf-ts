import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// 默认在 Node 原生环境跑（验证不依赖 DOM 也能解析）；
		// 需要 DOM 的用例在文件顶部用 @vitest-environment happy-dom 单独声明。
		environment: "node",
		include: ["test/**/*.test.ts"],
		// 样本回归用例放在 test/samples 下，只有提供了 OFD_SAMPLES_DIR 才会真正执行
		env: {
			OFD_SAMPLES_DIR: process.env.OFD_SAMPLES_DIR ?? "",
		},
		benchmark: {
			include: ["bench/**/*.bench.ts"],
		},
		testTimeout: 60_000,
	},
});
