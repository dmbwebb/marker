import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  files: 'test/integration/**/*.test.ts',
  workspaceFolder: './test/fixtures',
  mocha: {
    timeout: 20000,
  },
});
