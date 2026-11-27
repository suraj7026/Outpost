import { defineConfig, type Plugin } from 'vite';
import { compileSample, sampleExpress } from './src/a2ui/compile.mjs';

function a2uiSample(): Plugin {
  const id = 'virtual:a2ui-sample';
  const resolved = `\0${id}`;
  return {
    name: 'a2ui-sample',
    resolveId(source) {
      if (source === id) return resolved;
    },
    load(source) {
      if (source !== resolved) return;
      const { messages } = compileSample();
      return `export const messages = ${JSON.stringify(messages)};\nexport const express = ${JSON.stringify(sampleExpress)};\n`;
    },
  };
}

export default defineConfig({
  plugins: [a2uiSample()],
});
