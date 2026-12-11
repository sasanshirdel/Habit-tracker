import nextPlugin from '@next/eslint-plugin-next';
import reactHooks from 'eslint-plugin-react-hooks';
import base from '@habit/config/eslint';

// Same setup as apps/web (eslint-config-next is not used, ADR-0001).
export default [
  ...base,
  nextPlugin.configs['core-web-vitals'],
  reactHooks.configs.flat.recommended,
  { ignores: ['.next/**', 'next-env.d.ts'] },
];
